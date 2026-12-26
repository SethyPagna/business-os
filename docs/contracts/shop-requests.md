# A request for a shop

`submitShopRequest(env, request, networkKey)` in `cloudflare/console/src/shopIntake.ts` stores one request. It is closed unless the console variable `SHOP_REQUESTS` is exactly `on`. Storing a request creates no shop: only the owner can approve it.

The caller passes `networkKey`, the visitor's network and never its own: `clientNetworkKey` of the `CF-Connecting-IP` address (an IPv6 address counts by its /64). It is used only for the daily limit; an empty key makes all such callers share one limit, and a missing one stores nothing. The function does not limit the size of the request, so the caller must cap the body.

## The seven fields

All seven are text. A missing or extra field refuses the whole request. Lengths count characters (code points) after cleaning: names are put in one Unicode form, runs of spaces become one, and outer spaces are removed.

| Field | Rule |
| --- | --- |
| `request_key` | A lower-case UUID, new for each form sent. Sending the same request again is safe. |
| `shop_name` | 1 to 60 characters, with at least one letter or number. Control and direction characters are refused. |
| `address` | 3 to 30 characters: letters a to z, digits and single hyphens, starting with a letter. Outer spaces are removed and capitals lowered. Reserved words, and look-alikes of staff words and our names, are refused (below). |
| `contact_name` | As `shop_name`. |
| `phone` | 8 to 15 digits, with an optional `+`. Khmer digits, spaces, hyphens, dots and brackets are accepted. It is stored one way: a leading `0` or a bare `855` becomes `+855`. |
| `plan` | A plan key: `basic`, `pro`, `max` or `ultra`. |
| `language` | `en` or `km`. |

## Reserved addresses

- Staff words (`admin login signin support`) and our names (`flexos khshop businessos`) are read with look-alikes and doubled letters as one: `0` `o`; `1` `i` `l`; `3` `e`; `4` `a`; `5` `s`; `8` `b`; `rn` `nn` `m`; `vv` `w`; `cl` `d` (`nn` also stays two n's).
- A staff word is refused as a part between hyphens, or as neighbouring parts that join into exactly it (`log-in`), also before final digits or one final `s`.
- No part may begin with `admin`, or end with it (also before final digits or one `s`): `sysadmin-tools` is refused, `ahmad-min` is allowed.
- No part may begin with one of our names, and the address may not start with parts that join into exactly one, also before final digits or one `s` (`kh-shop2`); `dara-kh-shop` is allowed.
- The other reserved words (`api app www home console platform scheduler market marketplace shop shops signup account accounts help mail status security billing pay test staging demo sample static assets cdn staff owner official verify helpdesk payment payments`) are refused only when the whole address, hyphens removed, is exactly the word: `sh-op` is refused; `shop2`, `sh0p` and `mall` are allowed.

## Example

```json
{
  "request_key": "3f2b9c4e-7a1d-4c8e-9b2f-5d6e7a8b9c0d",
  "shop_name": "Sunrise Mart",
  "address": "sunrise-mart",
  "contact_name": "Sample Person",
  "phone": "+855 000 111 222",
  "plan": "basic",
  "language": "km"
}
```

## Answers

| Status | Code | Meaning |
| --- | --- | --- |
| 201 | `received` | Stored. `reference` is the 6-character number to quote. |
| 200 | `received` | Already stored: the same `reference`. It may have been approved or refused since. |
| 400 | `bad_request` | Missing or extra field, wrong type, or a bad `request_key`. |
| 422 | `invalid` | `fields` names each wrong field and why. |
| 409 | `request_key_reused` | This key was sent before with other values, or its refused request has since been erased. |
| 409 | `address_taken` | A shop already has this address, or one that reads like it. |
| 409 | `already_requested` | This phone, as stored, is already waiting for this address. |
| 429 | `too_many_requests` | A daily or waiting limit is full. `retryAfterSeconds` says how long to wait. |
| 500 | `server_error` | It may or may not be stored. Send the same request again with the same `request_key`. |
| 503 | `closed` | Requests are switched off. |

Reasons in `fields`: `address_rule`, `address_reserved`, `required`, `too_long`, `invalid_characters`, `phone_rule`, `plan_unknown`, `language_unknown`.

## The owner's routes

In `cloudflare/console/src/shops.ts`. All need the owner's session. The two decisions also need the headers `Content-Type: application/json`, `X-Console-Token` and `X-Console-Code` (a fresh six-digit code), from the console's own page. An error answer is `{ code, requestId }`, with `fields` for 422.

### `GET /api/shops`

Optional `before`: the `nextBefore` of the page above (`w12` or `d12`).

200: `{ waiting, requests, shops, nextBefore }`.

- `waiting`: how many requests wait.
- `requests`: up to 50, waiting first, then decided, each newest first. Fields: `id`, `reference`, `shop_name`, `address`, `contact_name`, `phone`, `plan`, `language`, `state` (`requested`, `approved`, `refused`), `revision`, `created_at`, `decided_at`, `decision_note`.
- `shops`: `id`, `address`, `shop_name`, `plan`, `state` (`approved`, `creating`, `live`, `disabled`).
- `nextBefore`: text, or `null` on the last page.

Other answers: 400 `bad_request`, 401 `signed_out`, 500 `server_error`.

Opening the list erases the name, contact, phone, note and hash of requests refused more than 90 days ago, 50 at a time.

### `POST /api/shop-requests/:id/approve`

Body, exactly: `{ revision, address, plan }`. `address` and `plan` may correct what was asked and follow the rules above.

### `POST /api/shop-requests/:id/refuse`

Body, exactly: `{ revision, note }`. `note` is 0 to 200 characters.

### Answers of both decisions

Checked in this order.

| Status | Code | Meaning |
| --- | --- | --- |
| 429 | `too_many_attempts` | Too many calls from this network. |
| 403 | `cross_origin_write_refused` | Not from the console's own page. |
| 401 | `signed_out` | No session, or it has ended. |
| 403 | `token_refused` | Missing or wrong `X-Console-Token`. |
| 415, 413, 400 | `bad_request` | Not JSON, too large, or not exactly the fields above. |
| 404 | `not_found` | The id is not a number, or names no request (after the code). |
| 422 | `invalid` | `fields` names `address`, `plan` or `note`. No code is spent. |
| 403 | `code_required` | No code. |
| 403 | `code_wrong` | Wrong or already used code. The fifth wrong one ends the session (401). |
| 409 | `changed` | The request was decided or its `revision` moved. |
| 409 | `address_taken` | Approve only: a shop has this address. The request stays waiting. |
| 500 | `server_error` | It may or may not be stored. Reload the list. |
| 200 | | `{ ok: true }` |
