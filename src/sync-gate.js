const cooldown = 60_000;
const lease = 120_000;

export async function withSyncGate(db, channel, manual, run) {
  const now = Date.now();
  const owner = crypto.randomUUID();
  const acquired = await db.prepare(`
    INSERT INTO discord_sync_gate VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (channel_id) DO UPDATE SET owner = ?2, lease_until = ?3,
      manual_after = CASE WHEN ?5 THEN ?4 ELSE manual_after END
    WHERE lease_until <= ?6 AND (NOT ?5 OR manual_after <= ?6)
    RETURNING owner
  `).bind(channel, owner, now + lease, manual ? now + cooldown : 0, Number(manual), now).first();
  if (!acquired) return false;
  try {
    return await run();
  } finally {
    await db.prepare(`
      UPDATE discord_sync_gate SET owner = NULL, lease_until = 0 WHERE channel_id = ? AND owner = ?
    `).bind(channel, owner).run();
  }
}
