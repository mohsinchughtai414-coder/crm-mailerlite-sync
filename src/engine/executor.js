// Every external write goes through here. It:
//  1. checks the write gate for that system (dry run = plan only),
//  2. claims the operation in the D1 ledger so the same write is never sent twice,
//  3. performs the write,
//     (if the result is uncertain, e.g. a 500, it is never sent again: `recover` may look up whether it landed),
//  4. reads the record back and checks the change really landed,
//  5. records the outcome in the audit log, and sends anything uncertain to the review queue.
import { sha256Hex, stableJson } from './normalise.js';

export async function guardedWrite(ctx, { kind, gate, keyParts, ids = {}, mappingId = null, perform, recover, verify }) {
  const { cfg, store } = ctx;
  const target = gate.startsWith('crm') ? 'crm' : 'mailerlite';
  const allowed = cfg.writes[gate] === true;
  if (!allowed) {
    await store.audit({ action: kind, outcome: 'planned', ...ids, dryRun: true, reason: cfg.dryRun ? 'dry_run' : `gate_${gate}_off` });
    ctx.report?.push({ kind, outcome: 'planned', ...ids });
    return { performed: false, planned: true };
  }

  const opKey = await sha256Hex(kind + '|' + stableJson(keyParts));
  const claim = await store.claim(opKey, kind, { target, mappingId });
  if (claim !== 'claimed') {
    if (claim === 'stale') await store.addReview({ reason: 'uncertain_write', mappingId, crmId: ids.crmId ?? null, mlId: ids.mlId ?? null, detail: { kind } });
    await store.audit({ action: kind, outcome: `skipped_${claim}`, ...ids, dryRun: false });
    ctx.report?.push({ kind, outcome: `duplicate_${claim}`, ...ids });
    return { performed: false, duplicate: claim };
  }

  let result;
  try {
    result = await perform(opKey);
  } catch (err) {
    if (err?.uncertain && recover) {
      // The write may have landed even though the call failed. Look it up; carry on only if it is really there.
      try { result = await recover(); } catch { result = null; }
      if (result) await store.audit({ action: kind, outcome: 'recovered', ...ids, dryRun: false, reason: errClass(err) });
    }
    if (result) {
      // found: fall through to the read-back check below
    } else if (err?.uncertain) {
      await store.setOp(opKey, 'review', 'uncertain');
      await store.addReview({ reason: 'uncertain_write', mappingId, crmId: ids.crmId ?? null, mlId: ids.mlId ?? null, detail: { kind } });
      await store.audit({ action: kind, outcome: 'uncertain', ...ids, dryRun: false, reason: errClass(err) });
      ctx.report?.push({ kind, outcome: 'uncertain', ...ids });
      return { performed: false, uncertain: true };
    } else {
      await store.setOp(opKey, 'failed', errClass(err));
      await store.audit({ action: kind, outcome: 'failed', ...ids, dryRun: false, reason: errClass(err) });
      ctx.report?.push({ kind, outcome: 'failed', ...ids });
      throw err;
    }
  }

  let verified = true;
  if (verify) {
    try { verified = await verify(result); } catch { verified = false; }
  }
  if (!verified) {
    await store.setOp(opKey, 'review', 'readback_mismatch');
    await store.addReview({ reason: 'verification_failed', mappingId, crmId: ids.crmId ?? null, mlId: ids.mlId ?? null, detail: { kind } });
    await store.audit({ action: kind, outcome: 'unverified', ...ids, dryRun: false });
    ctx.report?.push({ kind, outcome: 'unverified', ...ids });
    return { performed: true, verified: false, result };
  }
  await store.setOp(opKey, 'done');
  await store.audit({ action: kind, outcome: 'done', ...ids, dryRun: false });
  ctx.report?.push({ kind, outcome: 'done', ...ids });
  return { performed: true, verified: true, result };
}

// Short error label for the database (never the response body, which may contain personal data).
function errClass(err) {
  return `${err?.provider || 'error'}_${err?.status || (err?.uncertain ? 'uncertain' : 'exception')}`;
}
