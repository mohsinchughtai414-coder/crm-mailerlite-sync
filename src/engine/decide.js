// Pure decision functions. No network, no database. Each returns a plain object describing
// what SHOULD happen. The executor decides whether it is allowed to actually happen.
import { emailInScope } from '../config.js';
import { normName, normEmail } from './normalise.js';

const BLOCKED_ML = new Set(['unsubscribed', 'bounced', 'junk']);

// MailerLite subscriber signed up / joined a group -> should a CRM contact exist?
export function decideMlSignup({ sub, mapping, crmMatches, cfg }) {
  const email = normEmail(sub?.email);
  if (!email) return { action: 'skip', reason: 'invalid_email' };
  if (!emailInScope(cfg, email)) return { action: 'skip', reason: 'out_of_scope' };
  if (mapping) return { action: 'already_linked', crmId: mapping.crm_id };
  if (sub.status !== 'active') return { action: 'skip', reason: `subscriber_${sub.status || 'unknown'}` };
  if (cfg.signupGroupIds.length) {
    if (!Array.isArray(sub.groupIds)) return { action: 'needs_groups' }; // caller must fetch groups first
    if (!sub.groupIds.some((g) => cfg.signupGroupIds.includes(g))) return { action: 'skip', reason: 'not_in_signup_group' };
  }
  const matches = (crmMatches || []).filter((c) => normEmail(c.email) === email);
  if (matches.length > 1) return { action: 'review', reason: 'multiple_crm_matches', crmIds: matches.map((c) => c.id) };
  if (matches.length === 1) return { action: 'link_existing', crmId: matches[0].id };
  const firstName = normName(sub.firstName);
  const lastName = normName(sub.lastName);
  // The CRM refuses a new contact without a name (422), so a person adds it by hand instead.
  if (!firstName || !lastName) return { action: 'review', reason: 'ml_signup_missing_name' };
  return { action: 'create_crm_contact', email, firstName, lastName };
}

// CRM contact is on one or more mailing lists -> should they be in MailerLite groups?
export function decideCrmSignup({ contact, listIds, mlSub, cfg }) {
  const email = normEmail(contact?.email);
  if (!email) return { action: 'skip', reason: 'invalid_email' };
  if (!emailInScope(cfg, email)) return { action: 'skip', reason: 'out_of_scope' };
  if (contact.marketingConsent !== true) {
    return { action: 'skip', reason: contact.marketingConsent === false ? 'no_marketing_consent' : 'consent_unknown' };
  }
  const groupIds = [...new Set((listIds || []).map((l) => cfg.listGroupMap[String(l)]).filter(Boolean).map(String))];
  if (!groupIds.length) return { action: 'skip', reason: 'no_mapped_list' };
  if (mlSub && BLOCKED_ML.has(mlSub.status)) return { action: 'review', reason: `mailerlite_${mlSub.status}`, mlId: mlSub.id };
  if (!mlSub) return { action: 'create_ml_subscriber', email, firstName: normName(contact.firstName), lastName: normName(contact.lastName), groupIds };
  const missing = Array.isArray(mlSub.groupIds) ? groupIds.filter((g) => !mlSub.groupIds.includes(g)) : groupIds;
  return missing.length ? { action: 'assign_groups', mlId: mlSub.id, groupIds: missing } : { action: 'link_only', mlId: mlSub.id };
}

// Three-way comparison of one field against the last agreed value.
export function compareField(base, crmVal, mlVal, norm = normName) {
  const b = norm(base), c = norm(crmVal), m = norm(mlVal);
  if (c === m) return c === b ? { change: 'none' } : { change: 'rebase', value: c };
  if (c !== b && m === b) return { change: 'to_ml', value: c };
  if (m !== b && c === b) return { change: 'to_crm', value: m };
  return { change: 'conflict', crm: c, ml: m, base: b };
}

// Names: first and last are compared separately.
export function decideNameSync({ mapping, crm, ml, crmWins = false }) {
  let first = compareField(mapping.base_first, crm.firstName, ml.firstName);
  let last = compareField(mapping.base_last, crm.lastName, ml.lastName);
  // Rule agreed with the client: when names differ, the CRM name wins (if the CRM has one).
  if (crmWins) {
    if (first.change === 'conflict' && normName(crm.firstName)) first = { change: 'to_ml', value: normName(crm.firstName) };
    if (last.change === 'conflict' && normName(crm.lastName)) last = { change: 'to_ml', value: normName(crm.lastName) };
  }
  const conflicts = [];
  if (first.change === 'conflict') conflicts.push({ field: 'first_name', ...first });
  if (last.change === 'conflict') conflicts.push({ field: 'last_name', ...last });
  if (conflicts.length) return { action: 'conflict', conflicts };

  const toMl = first.change === 'to_ml' || last.change === 'to_ml';
  const toCrm = first.change === 'to_crm' || last.change === 'to_crm';
  const target = {
    firstName: 'value' in first ? first.value : normName(crm.firstName),
    lastName: 'value' in last ? last.value : normName(crm.lastName),
  };
  if (toMl && toCrm) return { action: 'update_both', ...target }; // different fields changed on each side
  if (toMl) return { action: 'update_ml', ...target };
  if (toCrm) return { action: 'update_crm', ...target };
  if (first.change === 'rebase' || last.change === 'rebase') return { action: 'rebase', ...target };
  return { action: 'none' };
}

// Email: only CRM -> MailerLite is automated. MailerLite -> CRM goes to review because the CRM
// email may be the member's login.
export function decideEmailSync({ mapping, crm, ml, cfg, mlOwnerOfNewEmail }) {
  const r = compareField(mapping.base_email, crm.email, ml.email, (v) => normEmail(v) || '');
  if (r.change === 'none') return { action: 'none' };
  if (r.change === 'rebase') return { action: 'rebase', email: r.value };
  if (r.change === 'conflict') return { action: 'review', reason: 'email_conflict' };
  if (r.change === 'to_crm') return { action: 'review', reason: 'email_changed_in_mailerlite' };
  // to_ml
  if (!emailInScope(cfg, r.value) || !emailInScope(cfg, ml.email)) return { action: 'skip', reason: 'out_of_scope' };
  if (mlOwnerOfNewEmail && mlOwnerOfNewEmail.id !== ml.id) return { action: 'review', reason: 'new_email_already_in_mailerlite' };
  if (BLOCKED_ML.has(ml.status)) return { action: 'review', reason: `mailerlite_${ml.status}` };
  return { action: 'update_ml_email', email: r.value };
}

// Unsubscribe on either side.
//  - MailerLite unsubscribe / spam report -> CRM suppression list (policy 'mirror'), else review.
//  - CRM "no emails" (suppression list or allow-email off) -> MailerLite unsubscribe (policy 'mirror'), else review.
// Bounces are never mirrored: a bounce is not the person saying no.
export function decideConsent({ source, crm, ml, cfg, event }) {
  const mirror = cfg.unsubscribePolicy === 'mirror';
  if (source === 'mailerlite') {
    const optedOut = ml && (ml.status === 'unsubscribed' || event === 'subscriber.spam_reported');
    if (!optedOut) return ml && BLOCKED_ML.has(ml.status) ? { action: 'review', reason: `mailerlite_${ml.status}` } : { action: 'none' };
    if (!crm) return { action: 'none', reason: 'no_crm_contact' };
    if (crm.suppressed) return { action: 'none', reason: 'already_suppressed' };
    return mirror ? { action: 'suppress_crm', crmId: crm.id } : { action: 'review', reason: 'mailerlite_unsubscribed' };
  }
  if (source === 'crm' && crm?.marketingConsent === false && ml && !BLOCKED_ML.has(ml.status)) {
    return mirror ? { action: 'unsubscribe_ml', mlId: ml.id } : { action: 'review', reason: 'crm_consent_withdrawn' };
  }
  return { action: 'none' };
}
