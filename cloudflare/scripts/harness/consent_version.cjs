'use strict'
// The version of the policies a customer agrees to, as the Worker has it now. Tests read it here, so a new version is one line in the code.
const fs = require('node:fs')
const path = require('node:path')

const found = /export const PORTAL_CONSENT_VERSION = '(portal-legal-\d{4}-\d{2}-\d{2})'/.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'lib', 'portalAccounts.ts'), 'utf8'))
if (!found) throw new Error('PORTAL_CONSENT_VERSION not found in src/lib/portalAccounts.ts')

module.exports = { CONSENT_VERSION: found[1] }
