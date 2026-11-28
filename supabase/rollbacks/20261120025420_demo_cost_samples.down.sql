-- Rollback of 20261120025420_demo_cost_samples (FIN1): the demo sample function. Samples already added stay until the
-- tables go (rollback of 025400 and 025300). Run first of the FIN1 rollbacks.
begin;
drop function if exists public.demo_cost_samples();
notify pgrst, 'reload schema';
commit;
