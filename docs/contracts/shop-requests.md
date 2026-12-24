# A request for a shop

`submitShopRequest(env, request, networkKey)` in `cloudflare/console/src/shopIntake.ts` stores one request. It is closed unless the console variable `SHOP_REQUESTS` is exactly `on`. Storing a request creates no shop: only the owner can approve it.

## The seven fields

All seven are text. A missing or extra field refuses the whole request.

| Field | Rule |
| --- | --- |
| `request_key` | A lower-case UUID, new for each form sent. Sending the same request again is safe. |
| `shop_name` | 1 to 60 characters. |
| `address` | 3 to 30 characters: letters a to z, digits and single hyphens, starting with a letter. Some words are reserved. |
| `contact_name` | 1 to 60 characters. |
| `phone` | 8 to 15 digits, with an optional `+`. Khmer digits, spaces, hyphens, dots and brackets are accepted. |
| `plan` | A plan key: `basic`, `pro`, `max` or `ultra`. |
| `language` | `en` or `km`. |

## Example

```json
{
  "request_key": "3f2b9c4e-7a1d-4c8e-9b2f-5d6e7a8b9c0d",
  "shop_name": "Sunrise Mart",
  "address": "sunrise-mart",
  "contact_name": "Sample Person",
  "phone": "+855 12 345 678",
  "plan": "basic",
  "language": "km"
}
```

## Answers

| Status | Code | Meaning |
| --- | --- | --- |
| 201 | `received` | Stored. `reference` is the 6-character number to quote. |
| 200 | `received` | Already stored: the same `reference`. |
| 400 | `bad_request` | Missing or extra field, wrong type, or a bad `request_key`. |
| 422 | `invalid` | `fields` names each wrong field and why. |
| 409 | `request_key_reused` | This key was sent before with other values. |
| 409 | `address_taken` | A shop already has this address, or one that reads like it. |
| 409 | `already_requested` | This phone is already waiting for this address. |
| 429 | `too_many_requests` | A daily or waiting limit is full. `retryAfterSeconds` says how long to wait. |
| 500 | `server_error` | Nothing was stored. Try again. |
| 503 | `closed` | Requests are switched off. |

Reasons in `fields`: `address_rule`, `address_reserved`, `required`, `too_long`, `invalid_characters`, `phone_rule`, `plan_unknown`, `language_unknown`.
