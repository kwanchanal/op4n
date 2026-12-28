begin;

-- Latest Links query plan (Feature Inventory Order 63, AC3).
-- The listing filters on coalesce(discovery_override, discovery_state), which
-- has no column statistics, so the planner assumed ~0.5% of rows match. With
-- 10,000 seeded links on Staging that estimate (51 rows) made it choose a
-- sequential scan plus a full sort (~40 ms, 30,577 buffers) instead of
-- canonical_links_public_latest_idx. Expression statistics fix the estimate,
-- and the plan becomes an index scan (~1.3 ms, 309 buffers), verified on
-- Staging inside a rolled-back transaction on 2026-12-28.
create statistics if not exists public.canonical_links_discovery_effective_stx
  on (coalesce(discovery_override, discovery_state)) from public.canonical_links;

analyze public.canonical_links;

commit;
