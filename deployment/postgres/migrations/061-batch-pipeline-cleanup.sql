-- Slice 5 removal A: the old batch pipeline leaves (design 4.6, 6.7, and 14 row 5, card t_7697a8e5).
-- Ruling 6: every function of the removal list leaves by its exact signature. Ruling 7: the
-- functions that read the two tables leave first, then the tables, then the functions that only a
-- dropped table or function used. No CASCADE: a dependency that blocks a drop is a missed reader.
-- `cc.delete_job_detail_rows` stays, because the kept trigger `job_detail_items_delete` on cc.jobs
-- calls it. `cc.job_settings`, `cc.job_settings_valid`, `cc.job_settings_revisions`, and the detail
-- cache tables and their remaining functions stay.

-- The 031 functions that read cc.job_batches.
DROP FUNCTION cc.refresh_job_batch_counters(uuid);
DROP FUNCTION cc.fan_in_job_batches(uuid);
DROP FUNCTION cc.reserve_job_batches(text,integer);
DROP FUNCTION cc.claim_job_batch(text,uuid,integer,uuid,text);
DROP FUNCTION cc.renew_job_batch_lease(text,uuid,integer,uuid);
DROP FUNCTION cc.publish_job_batch_version(text,uuid,integer,uuid,integer,text,jsonb,boolean,timestamptz);

-- The 032 planner functions that read the two tables.
DROP FUNCTION cc.create_job_plan(text,uuid,uuid,uuid,integer,uuid,text,integer,jsonb);
DROP FUNCTION cc.create_import_job_plan(text,jsonb,uuid,uuid,integer,uuid,text,integer,jsonb);

-- The 033 batch dispatch functions.
DROP FUNCTION cc.record_job_batch_start(text,uuid,integer,uuid,text);
DROP FUNCTION cc.recover_job_batches(text);
DROP FUNCTION cc.close_job_batch(text,uuid,integer,integer,text,jsonb,timestamptz);

-- The 034 batch runner functions.
DROP FUNCTION cc.read_job_batch_run(text,uuid,integer,uuid);
DROP FUNCTION cc.publish_job_batch_result(text,uuid,integer,uuid,integer,text,jsonb,boolean,timestamptz,jsonb);
DROP FUNCTION cc.release_job_batch(text,uuid,integer,uuid);
DROP FUNCTION cc.record_job_batch_failure(text,uuid,integer,uuid,text,text);
DROP FUNCTION cc.start_job_batch_polls(text);

-- The 036 detail loader functions that read cc.job_batches. The expiry writer and the finish
-- writer stay.
DROP FUNCTION cc.begin_job_detail_load(text,uuid);
DROP FUNCTION cc.replace_job_detail_batch(uuid,integer,integer,text,jsonb);

-- The 037 batch cancel and reconcile functions.
DROP FUNCTION cc.request_job_batch_cancel(uuid,integer,text,text,uuid);
DROP FUNCTION cc.claim_job_batch_verification(text,uuid,integer,integer,uuid);
DROP FUNCTION cc.read_job_batch_verification(text,uuid,integer,uuid);
DROP FUNCTION cc.renew_job_batch_verification(text,uuid,integer,uuid);
DROP FUNCTION cc.apply_job_batch_reconcile_entities(text,uuid,integer,jsonb);
DROP FUNCTION cc.publish_job_batch_reconcile(text,uuid,integer,uuid,integer,text,jsonb,jsonb);

-- The two tables of design 4.6.
DROP TABLE cc.job_audit_files;
DROP TABLE cc.job_batches;

-- The functions that only the dropped tables and functions used.
DROP FUNCTION cc.apply_job_batch_version(text,uuid,integer,uuid,integer,text,boolean);
DROP FUNCTION cc.job_batch_counts_valid(jsonb);
DROP FUNCTION cc.drop_confirmed_preview_targets(jsonb);
DROP FUNCTION cc.begin_device_write_confirm(uuid,integer,text,uuid,text,text);
DROP FUNCTION cc.finish_device_write_confirm(uuid,integer,text,uuid,uuid);