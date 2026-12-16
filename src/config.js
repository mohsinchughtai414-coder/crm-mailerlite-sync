// Central configuration. Every write gate defaults to OFF.
// A write only happens when ALL of the relevant flags allow it.

const VERSION = '1.0.0-beta.18';

function flag(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).trim().toLowerCase() === 'true';
}

// Accepts a JSON array (v0.12.0 style: ["a@example.com"]) or a comma-separated list.
function list(value) {
  if (!value) return [];
  const v = String(value).trim();
  if (v.startsWith('[')) {
    const arr = JSON.parse(v);
    if (!Array.isArray(arr)) throw new Error('Allowlist must be a JSON array');
    return arr.map((x) => String(x).trim()).filter(Boolean);
  }
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

function json(value, fallback) {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { throw new Error('Invalid JSON in configuration value'); }
}

export function loadConfig(env = {}) {
  const dryRun = flag(env.DRY_RUN, true); // default TRUE
  const external = flag(env.ALLOW_EXTERNAL_WRITES);
  const cfg = {
    version: VERSION,
    environment: env.ENVIRONMENT || 'staging',
    syncMode: env.SYNC_MODE || 'test', // 'test' = only allow-listed emails; 'live' = everyone eligible
    dryRun,
    writes: {
      crm: !dryRun && external && flag(env.ALLOW_CRM_WRITES),
      mailerlite: !dryRun && external && flag(env.ALLOW_MAILERLITE_WRITES),
      crmCreate: !dryRun && external && flag(env.ALLOW_CRM_WRITES) && flag(env.ALLOW_CRM_CONTACT_CREATION),
      emailSync: !dryRun && external && flag(env.ALLOW_EMAIL_SYNC),
    },
    // In test mode only these emails (lower-case) are ever processed.
    listActivityTypes: list(env.CRM_LIST_ACTIVITY_TYPES || 'userAddToMarketingList,userAddToMarketingListByEmbeddedForm'),
    listActivityRemoveTypes: list(env.CRM_LIST_REMOVE_TYPES || 'userRemoveFromMarketingList'),
    consentActivityTypes: list(env.CRM_CONSENT_ACTIVITY_TYPES || 'editContactPreferences,AdminEditContactPreferences,adminEditContact,AdminEditContact,editPersonalDetails,editPersonalDetailsExistingUser,contactEditedByCollegue,manualEmailUnsubscribe,manualUnsubscribeFromAllEmails,emailUnsubscribe,emailClientListUnsubscribe,emailMarkAsSpam'),
    testEmails: list(env.TEST_EMAIL_ALLOWLIST).map((e) => e.toLowerCase()),
    // {"<crm marketinglist id>": "<mailerlite group id>"}. Get CRM ids from GET /crm/lists.
    listGroupMap: json(env.LIST_GROUP_MAP, {}),
    // MailerLite group a new ML signup must be in to be created in the CRM. Empty = any group / no group.
    signupGroupIds: list(env.ML_SIGNUP_GROUP_IDS),
    // Unsubscribes: 'review' (default) records them for a person to action.
    // 'mirror' = unsubscribing in one system unsubscribes in the other (CRM suppression list <-> MailerLite).
    unsubscribePolicy: env.UNSUBSCRIBE_POLICY || 'review',
    // Names that differ in both systems: 'crm' (default, agreed with the client) = CRM name wins; 'review' = a person decides.
    // CRM 'no emails' vs a newer MailerLite signup: 'crm' (default, agreed 2026-12-09) = CRM always wins and they are unsubscribed;
    // 'newest' = an old CRM 'no emails' only goes to review.
    crmNoEmailRule: env.CRM_NO_EMAIL_RULE || 'crm',
    nameConflictRule: env.NAME_CONFLICT_RULE || 'crm',
    maxEventsPerRun: Number(env.MAX_EVENTS_PER_RUN || 25),
  };
  if (!['review', 'mirror'].includes(cfg.unsubscribePolicy)) {
    throw new Error('UNSUBSCRIBE_POLICY must be review or mirror');
  }
  if (!['test', 'live'].includes(cfg.syncMode)) throw new Error('SYNC_MODE must be test or live');
  return cfg;
}

// Is this email allowed to be processed at all under the current mode?
export function emailInScope(cfg, email) {
  if (!email) return false;
  if (cfg.syncMode === 'live') return true;
  return cfg.testEmails.includes(String(email).trim().toLowerCase());
}
