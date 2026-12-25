-- Users S5-B4b: an export of 50,000 users passes in each state of the database session and of the table
-- statistics (decision D1 of the S5-B4 review). No function body changes.

-- At the sixth export of a person with limited access, PostgreSQL makes one plan and keeps it in the
-- session. A plan from a small `cc.users` compares each selected user with each stored user. After the
-- table grows, a large export of that session stops at 5 seconds, the statement limit of the API. This
-- setting gives each export a new plan.
--
-- CREATE OR REPLACE drops a setting that it does not name, so a later body of this function names both.
ALTER FUNCTION cc.create_user_export_job(uuid,integer,text,uuid,jsonb,uuid,integer)
  SET plan_cache_mode=force_custom_plan;

-- One installation has one customer. An ANALYZE that sees exactly one user records a separate customer
-- for each user. After the table grows, a new plan then finds a selected user by the customer alone, so it
-- compares each stored user too. The fixed value applies from the next ANALYZE. With ten or more users,
-- ANALYZE finds this value itself.
ALTER TABLE cc.users ALTER COLUMN customer_id SET (n_distinct=1);
