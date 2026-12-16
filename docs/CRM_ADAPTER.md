# Using a different CRM

The sync engine talks to the CRM only through the object returned by `createCrm()` in `src/connectors/crm.js`.
To support another CRM, replace that file with one that returns an object with the methods below, and keep the
contact shape. Only Ready Membership has been tried live; treat any other adapter as untested until you run it
in dry run.

## Contact shape
`{ id, email, firstName, lastName, marketingConsent, suppressed, raw }`

## Methods used by the engine
| Method | Purpose |
|---|---|
| `getContact(id)` | Read one contact |
| `findByEmail(email)` | Returns an array; the engine only links when exactly one matches |
| `createContact({ email, firstName, lastName })` | Create, then read back |
| `updateNames(id, { firstName, lastName })` | Update names |
| `addSuppression(email, contactId)` | Record an unsubscribe |
| `supports.polling` | `true` if the three poll methods below exist |

Optional pollers (only when `supports.polling` is true): `listSignupSubmissions`, `listListActivity`,
`listSuppressionsSince`. Diagnostics used by `/status` routes: `listMarketingLists`, `listActivity`.

## Errors
Throw `ApiError` (see `src/http/fetchJson.js`). Set `uncertain: true` whenever a write may have happened
(timeouts, 5xx, a failed read-back). The engine then looks the record up instead of retrying, so a create is
never repeated blindly.

## Known Ready Membership specifics
Activity type names are set in `src/config.js`; they are specific to that CRM.
