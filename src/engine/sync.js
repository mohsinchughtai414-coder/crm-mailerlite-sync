// Orchestration: turns events and polls into decisions, and decisions into guarded writes.
import { decideMlSignup, decideCrmSignup, decideNameSync, decideEmailSync, decideConsent } from './decide.js';
import { guardedWrite } from './executor.js';
import { normEmail, normName, sha256Hex } from './normalise.js';
import { emailInScope } from '../config.js';

const sameNames = (a, b) => normName(a.firstName) === normName(b.firstName) && normName(a.lastName) === normName(b.lastName);

// ---------------------------------------------------------------------------
// MailerLite -> CRM
// ---------------------------------------------------------------------------
export async function handleMlEvent(ctx, { type, subscriber }) {
  const { store, ml, crm } = ctx;
  if (!subscriber?.id) return { outcome: 'skipped', reason: 'no_subscriber' };
  if (subscriber.email && !emailInScope(ctx.cfg, subscriber.email)) return { outcome: 'skipped', reason: 'out_of_scope' };

  // Always act on the current record, not the webhook copy (events can arrive late or out of order).
  const sub = await ml.getSubscriber(subscriber.id);
  if (!sub) return { outcome: 'skipped', reason: 'subscriber_not_found' };
  if (!emailInScope(ctx.cfg, sub.email)) return { outcome: 'skipped', reason: 'out_of_scope' };

  const mapping = await store.mappingByMl(sub.id);

  if (type === 'subscriber.unsubscribed' || type === 'subscriber.bounced' || type === 'subscriber.spam_reported') {
    return mlOptOut(ctx, sub, mapping, type);
  }

  if (mapping) return reconcilePair(ctx, mapping, { ml: sub });

  if (type === 'subscriber.deleted') return { outcome: 'skipped', reason: 'deleted_unmapped' };

  const crmMatches = await crm.findByEmail(sub.email);
  let d = decideMlSignup({ sub, mapping: null, crmMatches, cfg: ctx.cfg });
  if (d.action === 'needs_groups') {
    // Webhook copies may not include groups; fetch from the list endpoint is not needed because
    // GET /subscribers/{id} returns groups. If still missing, treat as not in group.
    d = decideMlSignup({ sub: { ...sub, groupIds: sub.groupIds || [] }, mapping: null, crmMatches, cfg: ctx.cfg });
  }

  switch (d.action) {
    case 'skip':
      await store.audit({ action: 'ml_signup', outcome: `skip_${d.reason}`, mlId: sub.id, dryRun: ctx.cfg.dryRun });
      return { outcome: 'skipped', reason: d.reason };
    case 'review':
      await store.addReview({ reason: d.reason, mlId: sub.id });
      return { outcome: 'review', reason: d.reason };
    case 'link_existing': {
      const contact = await crm.getContact(d.crmId);
      if (!ctx.cfg.dryRun) {
        const agree = contact && sameNames(contact, sub);
        await store.createMapping({ crmId: d.crmId, mlId: sub.id, email: normEmail(sub.email), first: agree ? normName(contact.firstName) : undefined, last: agree ? normName(contact.lastName) : undefined });
      }
      await store.audit({ action: 'link_existing', outcome: ctx.cfg.dryRun ? 'planned' : 'done', crmId: d.crmId, mlId: sub.id, dryRun: ctx.cfg.dryRun });
      // If names already differ, no snapshot is stored and the next check raises a conflict for a person to settle.
      return { outcome: 'linked', crmId: d.crmId };
    }
    case 'create_crm_contact': {
      const w = await guardedWrite(ctx, {
        kind: 'crm_create_contact', gate: 'crmCreate', keyParts: { email: d.email },
        ids: { mlId: sub.id },
        perform: () => crm.createContact({ email: d.email, firstName: d.firstName, lastName: d.lastName }),
        // After a 500/timeout: link the contact if the CRM did create it. None or several = a person decides.
        recover: async () => { const found = await crm.findByEmail(d.email); return found.length === 1 ? found[0] : null; },
        verify: async (created) => {
          if (!created?.id) return false;
          const back = await crm.getContact(created.id);
          return !!back && normEmail(back.email) === d.email && sameNames(back, d);
        },
      });
      if (w.performed && w.verified) {
        await store.createMapping({ crmId: w.result.id, mlId: sub.id, email: d.email, first: d.firstName, last: d.lastName });
        return { outcome: 'created', crmId: w.result.id };
      }
      return { outcome: w.planned ? 'planned' : 'not_created' };
    }
    default:
      return { outcome: 'skipped', reason: d.action };
  }
}

// MailerLite unsubscribe -> CRM suppression list (or review)
async function mlOptOut(ctx, sub, mapping, event) {
  const { store, crm, cfg } = ctx;
  let contact = mapping ? await crm.getContact(mapping.crm_id) : null;
  if (!contact) {
    const matches = await crm.findByEmail(sub.email);
    if (matches.length > 1) {
      await store.addReview({ reason: 'unsubscribe_multiple_crm_matches', mlId: sub.id, detail: { event } });
      return { outcome: 'review', reason: 'multiple_crm_matches' };
    }
    contact = matches[0] || null;
  }
  const d = decideConsent({ source: 'mailerlite', ml: sub, crm: contact, cfg, event });
  const ids = { crmId: contact?.id ?? null, mlId: sub.id };
  if (d.action === 'review') {
    await store.addReview({ reason: d.reason, mappingId: mapping?.id ?? null, ...ids, detail: { event } });
    await store.audit({ action: 'consent_change', outcome: 'review', ...ids, dryRun: cfg.dryRun, reason: d.reason });
    return { outcome: 'review', reason: d.reason };
  }
  if (d.action === 'suppress_crm') {
    const w = await guardedWrite(ctx, {
      kind: 'crm_add_suppression', gate: 'crm', keyParts: { crmId: contact.id, mlId: sub.id }, ids, mappingId: mapping?.id ?? null,
      perform: () => crm.addSuppression(normEmail(contact.email), contact.id),
      verify: async () => (await crm.getContact(contact.id))?.suppressed === true,
    });
    return { outcome: w.planned ? 'planned' : w.performed ? 'suppressed' : 'not_suppressed' };
  }
  await store.audit({ action: 'consent_change', outcome: `skip_${d.reason || 'none'}`, ...ids, dryRun: cfg.dryRun });
  return { outcome: 'skipped', reason: d.reason || 'none' };
}

// ---------------------------------------------------------------------------
// CRM -> MailerLite: someone signed up to a CRM email list (signup form submission)
// ---------------------------------------------------------------------------
// A person ticked (or unticked) an email list on their own CRM profile. Logged-in tick = consent for that list.
export async function handleCrmListActivity(ctx, a) {
  const { store, crm, cfg } = ctx;
  const listKey = a.listId && Object.keys(cfg.listGroupMap).find((k) => k.toLowerCase() === String(a.listId).toLowerCase());
  if (!listKey) return { outcome: 'skipped', reason: 'no_mapped_list' };
  if (!a.contactId) return { outcome: 'skipped', reason: 'no_contact' };
  const contact = await crm.getContact(a.contactId);
  if (!contact) return { outcome: 'skipped', reason: 'contact_not_found' };
  if (!emailInScope(cfg, normEmail(contact.email))) return { outcome: 'skipped', reason: 'out_of_scope' };
  if (cfg.listActivityRemoveTypes.includes(a.type)) {
    // Taking yourself off one list: take them out of the matching MailerLite group only.
    const groupId = String(cfg.listGroupMap[listKey]);
    const mlSub = await ctx.ml.getSubscriber(normEmail(contact.email));
    if (!mlSub) return { outcome: 'skipped', reason: 'not_in_mailerlite' };
    if (!(mlSub.groupIds || []).map(String).includes(groupId)) return { outcome: 'skipped', reason: 'not_in_group' };
    const w = await guardedWrite(ctx, {
      kind: 'ml_unassign_group', gate: 'mailerlite', keyParts: { mlId: mlSub.id, g: groupId, a: a.id }, ids: { crmId: contact.id, mlId: mlSub.id },
      perform: () => ctx.ml.unassignGroup(mlSub.id, groupId),
      verify: async () => !((await ctx.ml.getSubscriber(mlSub.id))?.groupIds || []).map(String).includes(groupId),
    });
    return { outcome: w.planned ? 'planned' : w.performed ? 'removed_from_group' : 'not_removed' };
  }
  return handleCrmSignup(ctx, { id: a.id, listId: listKey, contactId: contact.id, email: contact.email, firstName: contact.firstName, lastName: contact.lastName, verified: true, spam: false });
}

// Someone changed email preferences in the CRM (staff or the person). We don't trust the log text:
// we re-read the contact, and if they now say "no emails" we unsubscribe them in MailerLite.
const EMAIL_PREF_TYPES = new Set(['editContactPreferences', 'AdminEditContactPreferences', 'manualEmailUnsubscribe', 'manualUnsubscribeFromAllEmails', 'emailUnsubscribe', 'emailClientListUnsubscribe', 'emailMarkAsSpam']);
export async function handleCrmConsentActivity(ctx, a) {
  const { store, ml, crm, cfg } = ctx;
  if (!a.contactId) return { outcome: 'skipped', reason: 'no_contact' };
  const contact = await crm.getContact(a.contactId);
  if (!contact) return { outcome: 'skipped', reason: 'contact_not_found' };
  const email = normEmail(contact.email);
  // Linked already: a full re-check covers email address, names and consent together.
  const mapping = await store.mappingByCrm(contact.id);
  if (mapping && mapping.status === 'active') {
    const mlNow = await ml.getSubscriber(mapping.ml_id);
    if (mlNow && (emailInScope(cfg, email) || emailInScope(cfg, mlNow.email))) { await reconcilePair(ctx, mapping, { crm: contact, ml: mlNow, crmChanged: EMAIL_PREF_TYPES.has(a.type) }); return { outcome: 'reconciled' }; }
  }
  if (!email || !emailInScope(cfg, email)) return { outcome: 'skipped', reason: 'out_of_scope' };
  if (contact.marketingConsent !== false) return { outcome: 'skipped', reason: 'still_allows_email' };
  const mlSub = await ml.getSubscriber(email);
  if (!mlSub) return { outcome: 'skipped', reason: 'not_in_mailerlite' };
  const d = decideConsent({ source: 'crm', crm: contact, ml: mlSub, cfg });
  const ids = { crmId: contact.id, mlId: mlSub.id };
  if (d.action === 'review') { await store.addReview({ reason: d.reason, ...ids }); return { outcome: 'review', reason: d.reason }; }
  if (d.action !== 'unsubscribe_ml') return { outcome: 'skipped', reason: 'already_unsubscribed' };
  const w = await guardedWrite(ctx, {
    kind: 'ml_unsubscribe', gate: 'mailerlite', keyParts: { mlId: mlSub.id, at: mlSub.updatedAt || mlSub.subscribedAt || null }, ids,
    perform: (key) => ml.unsubscribe(mlSub.id, key),
    verify: async () => (await ml.getSubscriber(mlSub.id))?.status === 'unsubscribed',
  });
  return { outcome: w.planned ? 'planned' : w.performed ? 'unsubscribed' : 'not_unsubscribed' };
}

export async function handleCrmSignup(ctx, s) {
  const { store, ml, crm, cfg } = ctx;
  const email = normEmail(s.email);
  if (!email) return { outcome: 'skipped', reason: 'invalid_email' };
  if (!emailInScope(cfg, email)) return { outcome: 'skipped', reason: 'out_of_scope' };
  if (s.spam) return { outcome: 'skipped', reason: 'marked_as_spam' };
  if (!s.verified) return { outcome: 'skipped', reason: 'not_verified' };

  let contact = s.contactId ? await crm.getContact(s.contactId) : null;
  if (!contact && !s.contactId) { const found = await crm.findByEmail(email); if (found.length === 1) contact = found[0]; }
  // The signup itself is the consent for this list, unless the contact has since said "no emails".
  const signupContact = {
    id: contact?.id ?? s.contactId, email,
    firstName: contact?.firstName ?? s.firstName, lastName: contact?.lastName ?? s.lastName,
    marketingConsent: contact?.marketingConsent === false ? false : true,
  };
  const mlSub = await ml.getSubscriber(email);
  const d = decideCrmSignup({ contact: signupContact, listIds: [s.listId], mlSub, cfg });
  const ids = { crmId: signupContact.id ?? null, mlId: mlSub?.id ?? null };
  const canMap = !!signupContact.id;

  switch (d.action) {
    case 'skip':
      await store.audit({ action: 'crm_signup', outcome: `skip_${d.reason}`, ...ids, dryRun: cfg.dryRun });
      return { outcome: 'skipped', reason: d.reason };
    case 'review':
      await store.addReview({ reason: d.reason, ...ids, detail: { list: s.listId } });
      return { outcome: 'review', reason: d.reason };
    case 'create_ml_subscriber': {
      const w = await guardedWrite(ctx, {
        kind: 'ml_create_subscriber', gate: 'mailerlite', keyParts: { email: await sha256Hex(email), groups: d.groupIds }, ids,
        perform: (key) => ml.upsertSubscriber({ email, firstName: d.firstName, lastName: d.lastName, groupIds: d.groupIds }, key),
        verify: async (r) => {
          const back = await ml.getSubscriber(r.subscriber?.id || email);
          return !!back && back.email === email && d.groupIds.every((g) => (back.groupIds || []).includes(g));
        },
      });
      if (w.performed && w.verified && canMap && !(await store.mappingByCrm(signupContact.id))) {
        await store.createMapping({ crmId: signupContact.id, mlId: w.result.subscriber.id, email, first: d.firstName, last: d.lastName });
      }
      return { outcome: w.planned ? 'planned' : w.performed ? 'created' : 'not_created' };
    }
    case 'assign_groups':
    case 'link_only': {
      for (const g of d.groupIds || []) {
        await guardedWrite(ctx, {
          kind: 'ml_assign_group', gate: 'mailerlite', keyParts: { mlId: d.mlId, g }, ids,
          perform: (key) => ml.assignGroup(d.mlId, g, key),
          verify: async () => ((await ml.getSubscriber(d.mlId))?.groupIds || []).includes(g),
        });
      }
      if (!cfg.dryRun && canMap && !(await store.mappingByCrm(signupContact.id)) && !(await store.mappingByMl(d.mlId))) {
        const agree = sameNames(signupContact, mlSub);
        await store.createMapping({ crmId: signupContact.id, mlId: d.mlId, email, first: agree ? normName(signupContact.firstName) : undefined, last: agree ? normName(signupContact.lastName) : undefined });
      }
      return { outcome: d.action === 'link_only' ? 'already_in_group' : 'grouped', mlId: d.mlId };
    }
    default:
      return { outcome: 'skipped', reason: d.action };
  }
}

// CRM "no emails" (new suppression record) -> MailerLite unsubscribe (or review)
export async function handleCrmSuppression(ctx, sup) {
  const { store, ml, cfg } = ctx;
  const email = normEmail(sup.email);
  if (!email || !emailInScope(cfg, email)) return { outcome: 'skipped', reason: 'out_of_scope' };
  if (!['optout', 'manual', 'spamcomplaint'].includes(sup.type)) return { outcome: 'skipped', reason: `type_${sup.type}` };
  const mlSub = await ml.getSubscriber(email);
  if (!mlSub) return { outcome: 'skipped', reason: 'not_in_mailerlite' };
  const d = decideConsent({ source: 'crm', crm: { id: sup.contactId, marketingConsent: false }, ml: mlSub, cfg });
  const ids = { crmId: sup.contactId, mlId: mlSub.id };
  if (d.action === 'review') {
    await store.addReview({ reason: d.reason, ...ids });
    return { outcome: 'review', reason: d.reason };
  }
  if (d.action === 'unsubscribe_ml') {
    const w = await guardedWrite(ctx, {
      kind: 'ml_unsubscribe', gate: 'mailerlite', keyParts: { mlId: mlSub.id, at: mlSub.updatedAt || mlSub.subscribedAt || null }, ids,
      perform: (key) => ml.unsubscribe(mlSub.id, key),
      verify: async () => (await ml.getSubscriber(mlSub.id))?.status === 'unsubscribed',
    });
    return { outcome: w.planned ? 'planned' : w.performed ? 'unsubscribed' : 'not_unsubscribed' };
  }
  return { outcome: 'skipped', reason: 'already_unsubscribed' };
}

// ---------------------------------------------------------------------------
// Linked pair: names, consent
// ---------------------------------------------------------------------------
// Snapshots store hashes. Turn a hash back into "which side still has the agreed value".
// Returns the agreed value if one side still matches it; a sentinel that matches neither side if
// both changed; null-safe for mappings created before snapshots existed (treated as unknown).
const UNKNOWN = '\u0000unknown-base';
async function resolveBase(store, field, hash, crmVal, mlVal) {
  if (!hash) return UNKNOWN;
  if ((await store.hash(field, crmVal)) === hash) return crmVal;
  if ((await store.hash(field, mlVal)) === hash) return mlVal;
  return UNKNOWN;
}

export async function reconcilePair(ctx, mapping, prefetched = {}) {
  const { store, ml, crm, cfg } = ctx;
  if (mapping.status && mapping.status !== 'active') return { outcome: 'skipped', reason: `mapping_${mapping.status}` };
  const crmC = prefetched.crm || (await crm.getContact(mapping.crm_id));
  const mlS = prefetched.ml || (await ml.getSubscriber(mapping.ml_id));
  if (!crmC || !mlS) {
    await store.addReview({ reason: !crmC ? 'crm_contact_missing' : 'ml_subscriber_missing', mappingId: mapping.id, crmId: mapping.crm_id, mlId: mapping.ml_id });
    // Stop checking a link whose record is gone, so the same problem isn't re-checked every run.
    if (!cfg.dryRun) await store.setMappingStatus(mapping.id, 'review');
    return { outcome: 'review', reason: 'missing_record' };
  }
  if (!emailInScope(cfg, crmC.email) && !emailInScope(cfg, mlS.email)) return { outcome: 'skipped', reason: 'out_of_scope' };

  const base = {
    base_first: await resolveBase(store, 'first_name', mapping.snap?.first_name, crmC.firstName, mlS.firstName),
    base_last: await resolveBase(store, 'last_name', mapping.snap?.last_name, crmC.lastName, mlS.lastName),
    base_email: await resolveBase(store, 'email', mapping.snap?.email, crmC.email, mlS.email),
  };
  const m = { ...mapping, ...base };
  const ids = { crmId: crmC.id, mlId: mlS.id };
  const result = { outcome: 'checked', actions: [] };

  // Consent: CRM withdrawal. Only a NEW "no emails" in the CRM (we saw it change) unsubscribes in MailerLite.
  // An old "no emails" found on a routine check or when first linking someone who just signed up in
  // MailerLite is not acted on: the newer MailerLite sign-up may be the person changing their mind.
  let c = decideConsent({ source: 'crm', crm: crmC, ml: mlS, cfg });
  if (c.action === 'unsubscribe_ml' && !prefetched.crmChanged && cfg.crmNoEmailRule !== 'crm') c = { action: 'review', reason: 'crm_no_email_but_mailerlite_subscribed' };
  if (c.action !== 'review' && !cfg.dryRun) await store.resolveReviewsFor(m.id, 'crm_no_email_but_mailerlite_subscribed');
  if (c.action === 'review') {
    await store.addReview({ reason: c.reason, mappingId: m.id, ...ids });
    result.actions.push('consent_review');
  } else if (c.action === 'unsubscribe_ml') {
    await guardedWrite(ctx, {
      kind: 'ml_unsubscribe', gate: 'mailerlite', keyParts: { mlId: mlS.id, at: mlS.updatedAt || mlS.subscribedAt || null }, ids, mappingId: m.id,
      perform: (key) => ml.unsubscribe(mlS.id, key),
      verify: async () => (await ml.getSubscriber(mlS.id))?.status === 'unsubscribed',
    });
    result.actions.push('ml_unsubscribe');
  }

  // Names
  const n = decideNameSync({ mapping: m, crm: crmC, ml: mlS, crmWins: cfg.nameConflictRule === 'crm' });
  result.actions.push(`names_${n.action}`);
  if (n.action === 'conflict') {
    for (const x of n.conflicts) await store.addConflict(m.id, x.field, mapping.snap?.[x.field] ? 'changed_on_both_sides' : 'no_agreed_value');
    await store.audit({ action: 'name_sync', outcome: 'conflict', ...ids, dryRun: cfg.dryRun });
  } else if (n.action !== 'none') {
    const target = { firstName: n.firstName, lastName: n.lastName };
    let okMl = true, okCrm = true;
    if (n.action === 'update_ml' || n.action === 'update_both') {
      const w = await guardedWrite(ctx, {
        kind: 'ml_update_names', gate: 'mailerlite', keyParts: { mlId: mlS.id, v: m.version, ...target }, ids, mappingId: m.id,
        perform: (key) => ml.updateNames(mlS.id, target, key),
        verify: async () => sameNames(await ml.getSubscriber(mlS.id) || {}, target),
      });
      okMl = w.performed && w.verified;
    }
    if (n.action === 'update_crm' || n.action === 'update_both') {
      const w = await guardedWrite(ctx, {
        kind: 'crm_update_names', gate: 'crm', keyParts: { crmId: crmC.id, v: m.version, ...target }, ids, mappingId: m.id,
        perform: () => crm.updateNames(crmC.id, target),
        // Names must match AND no other CRM field may have changed (same check as the original version).
        verify: async (r) => r.unexpectedChanged.length === 0 && sameNames(r.after || {}, target),
      });
      okCrm = w.performed && w.verified;
    }
    if ((n.action === 'rebase' && !cfg.dryRun) || (okMl && okCrm && n.action !== 'rebase')) {
      await store.updateBase(m.id, { first: n.firstName, last: n.lastName });
      if (!cfg.dryRun) await store.resolveConflictsFor(m.id);
    }
  } else if (!cfg.dryRun) {
    await store.resolveConflictsFor(m.id); // names agree now
  }

  // Email
  if (cfg.writes.emailSync || cfg.dryRun) {
    const crmEmail = normEmail(crmC.email);
    const owner = crmEmail && crmEmail !== mlS.email ? await ml.getSubscriber(crmEmail) : null;
    const e = decideEmailSync({ mapping: m, crm: crmC, ml: mlS, cfg, mlOwnerOfNewEmail: owner });
    result.actions.push(`email_${e.action}`);
    if (e.action === 'review') {
      await store.addReview({ reason: e.reason, mappingId: m.id, ...ids });
    } else if (e.action === 'rebase' && !cfg.dryRun) {
      await store.updateBase(m.id, { email: e.email });
    } else if (e.action === 'update_ml_email') {
      const w = await guardedWrite(ctx, {
        kind: 'ml_update_email', gate: 'emailSync', keyParts: { mlId: mlS.id, to: await sha256Hex(e.email) }, ids, mappingId: m.id,
        perform: (key) => ml.updateEmail(mlS.id, e.email, key),
        verify: async () => (await ml.getSubscriber(mlS.id))?.email === e.email,
      });
      if (w.performed && w.verified) await store.updateBase(m.id, { email: e.email });
    }
  }

  if (!cfg.dryRun) await store.touchMapping(m.id);
  return result;
}

// ---------------------------------------------------------------------------
// One full cycle (cron, or POST /run)
// ---------------------------------------------------------------------------
export async function runCycle(ctx, source = 'cron') {
  const { store, crm, cfg } = ctx;
  const summary = { inbox: 0, crm_polled: 0, reconciled: 0, done: 0, errors: 0 };
  const runId = await store.startRun(source);
  let budget = cfg.maxEventsPerRun;
  // Cloudflare limits outside calls per run (50 on the free plan). Stop early and leave the rest for next run.
  const room = (n) => !ctx.meter || ctx.meter.limit - ctx.meter.used >= n;
  const errClass = (err) => `${err?.provider || err?.name || 'error'}_${err?.status || 'exception'}`;

  // 1. Webhook inbox
  for (const ev of await store.pending(budget)) {
    if (!room(10)) break;
    budget -= 1;
    try {
      const r = await handleMlEvent(ctx, { type: ev.event_type, subscriber: { id: ev.source_record_id } });
      await store.finishEvent(ev.id, r.outcome, r.reason || null);
      summary.inbox += 1; summary.done += 1;
    } catch (err) {
      summary.errors += 1;
      await store.retryEvent(ev.id, errClass(err));
      await store.audit({ action: 'inbox_event', outcome: 'error', mlId: ev.source_record_id, dryRun: cfg.dryRun, reason: errClass(err) });
    }
  }

  // 2. CRM polling: email-list signups (for mapped lists) and new "no emails" suppressions.
  //    Each record goes through incoming_events with a stable key, so it is handled once only.
  if (crm.supports.polling && budget > 0) {
    const pollFeed = async (checkpoint, fetchPage, keyOf, handle, size = 50) => {
      // Checkpoints are stored in the CRM's own datetime format (taken from records it returned), so we
      // never depend on clock or timezone differences. First run looks back one day; duplicates are ignored.
      const since = (await store.getState(checkpoint)) || 'now-1d';
      let failed = false, reachedEnd = false, newest = null;
      try {
        for (let pageNo = 1; pageNo <= 10 && !failed; pageNo++) {
          if (!room(12)) { failed = true; break; }
          const items = await fetchPage(since, size, pageNo);
          for (const it of items) {
            if (it.createdAt && (!newest || it.createdAt > newest)) newest = it.createdAt;
            if (it.skip) continue; // not a list we sync: nothing to record
            const key = keyOf(it);
            if (await store.eventByKey(key)) continue; // already handled
            if (budget <= 0 || !room(10)) { failed = true; break; }
            await store.enqueue({ key, source: 'crm', type: checkpoint.split(':')[0], recordId: it.id });
            budget -= 1;
            const ev = await store.eventByKey(key);
            try {
              const r = await handle(it);
              await store.finishEvent(ev.id, r.outcome, r.reason || null);
              summary.crm_polled += 1; summary.done += 1;
            } catch (err) {
              failed = true; summary.errors += 1;
              await store.deleteEventIfNew(ev.id); // so the next poll retries it
              await store.audit({ action: checkpoint.split(':')[0], outcome: 'error', crmId: it.contactId ?? null, dryRun: cfg.dryRun, reason: errClass(err) });
              break;
            }
          }
          if (items.length < size) { reachedEnd = true; break; }
        }
        // Only move forward once everything since `since` has been seen and handled.
        if (!failed && reachedEnd && newest) await store.setState(checkpoint, newest);
      } catch (err) {
        summary.errors += 1;
        await store.audit({ action: checkpoint.split(':')[0], outcome: 'error', dryRun: cfg.dryRun, reason: errClass(err) });
      }
    };

    for (const listId of Object.keys(cfg.listGroupMap)) {
      await pollFeed(`crm_signups:${listId}`, (since, n, p) => crm.listSignupSubmissions(listId, since, n, p), (it) => `crm-signup:${it.id}`, (it) => handleCrmSignup(ctx, it));
    }
    // One read of the CRM Activity log covers list ticks/unticks and email-preference changes.
    const mapped = new Set(Object.keys(cfg.listGroupMap).map((x) => x.toLowerCase()));
    const listTypes = new Set([...cfg.listActivityTypes, ...cfg.listActivityRemoveTypes]);
    const consentTypes = new Set(cfg.consentActivityTypes);
    const kindOf = (r) => {
      if (listTypes.has(r.type)) return r.listId && mapped.has(r.listId.toLowerCase()) ? 'list' : null;
      if (consentTypes.has(r.type)) return 'consent';
      return null;
    };
    await pollFeed('crm_activity',
      async (since, n, p) => (await crm.listListActivity(null, since, n, p)).map((r) => { const kind = kindOf(r); return kind ? { ...r, kind } : { ...r, skip: true }; }),
      (it) => `crm-activity:${it.id}`,
      async (it) => {
        // Handled by an earlier version under its old key: don't do it twice.
        if (await store.eventByKey(`crm-${it.kind === 'list' ? 'list' : 'consent'}-activity:${it.id}`)) return { outcome: 'skipped', reason: 'already_handled' };
        return it.kind === 'list' ? handleCrmListActivity(ctx, it) : handleCrmConsentActivity(ctx, it);
      }, 200);
    await pollFeed('crm_suppressions', (since, n, p) => crm.listSuppressionsSince(since, n, p), (it) => `crm-suppression:${it.id}`, (it) => handleCrmSuppression(ctx, it));
  }

  // 3. Safety net: re-check the least recently checked linked pairs
  if (budget > 0) {
    for (const mp of await store.dueMappings(Math.min(budget, 10))) {
      if (!room(8)) break;
      try { await reconcilePair(ctx, mp); summary.reconciled += 1; summary.done += 1; } catch (err) {
        summary.errors += 1;
        await store.audit({ action: 'reconcile', outcome: 'error', crmId: mp.crm_id, mlId: mp.ml_id, dryRun: cfg.dryRun, reason: errClass(err) });
      }
    }
  }
  await store.finishRun(runId, summary);
  return summary;
}
