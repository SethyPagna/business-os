#!/usr/bin/env node
// The old one-command release publishes whatever is in this folder. A running
// shop is released on GitHub, which tests first and takes a restore point.
'use strict'

if (process.env.BUSINESS_OS_FIRST_SETUP !== '1') {
  console.error('To release an update, use the release on GitHub (Actions, then Deploy); this old command is only for the first set-up of a new shop, with BUSINESS_OS_FIRST_SETUP=1.')
  process.exit(1)
}
