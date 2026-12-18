-- Jobs slice 5 removal C: the old user write storage and the typeless cancel leave (design 4.6,
-- section 7.2, and section 8, card t_90d0a4c5).
-- Ruling 1: every old user plan, preview, job, and cancel function leaves, and the eight old user
-- write tables leave. Design 4.6 replaces `cc.user_category_plans` and `cc.user_schema_change_jobs`
-- with jobConfig, and replaces the six `cc.user_attribute_*` preview tables with no preview
-- storage and jobConfig. Ruling 1 of 8a/8b deferred this drop, and part 9d left
-- `cc.request_job_cancel` with the user kinds only because no route creates a typeless job now.
-- Ruling 2: every function leaves by its exact signature, all functions before the tables, and
-- the tables in foreign key order. No CASCADE: a dependency that blocks a drop is a missed reader.
-- The eight kept helpers of 025/026 (`cc.user_schema_manager`, `cc.job_failure_known`,
-- `cc.store_user_attribute_categories`, `cc.store_user_attribute_category`,
-- `cc.remove_user_category`, `cc.remove_user_attribute`, `cc.widen_user_attribute`, and
-- `cc.upsert_users`), `cc.user_attribute_writer(uuid,integer)`, and the 048 and 051 new-model user
-- write functions stay unchanged.

-- The 025 plan route functions. The category plan is a file under `previews/{planId}/`, and the
-- typed job reads its action and detail from `cc.jobs` and its jobConfig.
DROP FUNCTION cc.read_user_category_plan_base(uuid,integer);
DROP FUNCTION cc.create_user_category_plan(uuid,integer,text,integer,text,text,text,text,text,jsonb,jsonb,text,text,integer);
DROP FUNCTION cc.user_category_plan_projection(cc.user_category_plans);
DROP FUNCTION cc.read_user_category_plan(uuid,integer,uuid);
DROP FUNCTION cc.user_category_job_receipt(uuid);
DROP FUNCTION cc.confirm_user_category_plan(uuid,integer,uuid,text,text,uuid);

-- The 026 category job functions. `cc.apply_user_category_job` and the 048 confirm functions
-- replace the row-backed job and its settlement.
DROP FUNCTION cc.record_user_schema_change_start(text,uuid,uuid,text);
DROP FUNCTION cc.abandon_user_schema_change_start(text,uuid,uuid);
DROP FUNCTION cc.claim_user_schema_change(text,uuid,uuid,uuid);
DROP FUNCTION cc.begin_user_schema_change_write(text,uuid,uuid,uuid);
DROP FUNCTION cc.settle_user_schema_change(text,uuid,uuid,uuid,text,text,text,jsonb,jsonb,timestamp with time zone);
DROP FUNCTION cc.recover_user_schema_change_jobs(text);
DROP FUNCTION cc.apply_user_category_change(text,cc.user_category_plans);
DROP FUNCTION cc.user_schema_change_stop_reason(text,uuid,integer,integer);

-- The 028 preview route functions. The value plan is a file under `previews/{previewId}/`, and
-- the typed job reads its rows from its job files.
DROP FUNCTION cc.read_user_attribute_preview_base(uuid,integer);
DROP FUNCTION cc.user_value_credential(uuid,integer,text,integer);
DROP FUNCTION cc.user_attribute_preview_projection(cc.user_attribute_previews);
DROP FUNCTION cc.create_user_attribute_preview(uuid,integer,text,integer,text,jsonb,jsonb,jsonb,integer);
DROP FUNCTION cc.append_user_attribute_preview_targets(uuid,integer,uuid,jsonb);
DROP FUNCTION cc.complete_user_attribute_preview(uuid,integer,uuid,text);
DROP FUNCTION cc.read_user_attribute_preview(uuid,integer,uuid);
DROP FUNCTION cc.read_user_attribute_preview_targets(uuid,integer,uuid,text,integer,text,text,integer);
DROP FUNCTION cc.user_attribute_job_receipt(uuid);
DROP FUNCTION cc.confirm_user_attribute_preview(uuid,integer,uuid,text,uuid);

-- Every function that 029 defines: the value job claim, settlement, recovery, and cancel helpers,
-- the typed admission that 048 replaced, and the typeless cancel. `cc.apply_user_attribute_job_values`,
-- `cc.begin_user_value_confirm`, `cc.finish_user_value_confirm`, and
-- `cc.read_user_value_preview_base` of 051 stay.
DROP FUNCTION cc.user_attribute_terminal_status(uuid);
DROP FUNCTION cc.refresh_user_attribute_counters(uuid);
DROP FUNCTION cc.user_attribute_stop_reason(text,uuid,integer,integer,boolean);
DROP FUNCTION cc.user_attribute_work_fields(uuid);
DROP FUNCTION cc.user_attribute_work_row(cc.user_attribute_preview_targets,uuid);
DROP FUNCTION cc.claim_user_attribute_updates(text,uuid,uuid,uuid,integer);
DROP FUNCTION cc.settle_user_attribute_updates(text,uuid,uuid,uuid,jsonb,timestamp with time zone,text);
DROP FUNCTION cc.finish_user_attribute_job(text,uuid,uuid,uuid,text);
DROP FUNCTION cc.claim_user_attribute_verification(text,uuid,uuid,jsonb,integer);
DROP FUNCTION cc.skip_user_attribute_pending(uuid,text);
DROP FUNCTION cc.recover_user_attribute_jobs(text);
DROP FUNCTION cc.claim_user_attribute_verification_one(text,uuid,uuid,integer);
DROP FUNCTION cc.settle_user_attribute_verification(text,uuid,uuid,integer,text,text,text,integer,text,jsonb,timestamp with time zone);
DROP FUNCTION cc.record_user_attribute_start(text,uuid,uuid,text);
DROP FUNCTION cc.abandon_user_attribute_start(text,uuid,uuid);
DROP FUNCTION cc.read_user_attribute_verification(text,uuid,uuid,integer);
DROP FUNCTION cc.begin_user_attribute_write(text,uuid,uuid,uuid);
DROP FUNCTION cc.extend_user_attribute_attempt(text,uuid,uuid,uuid);
DROP FUNCTION cc.stop_user_attribute_job(text,uuid,uuid,uuid,text,boolean);
DROP FUNCTION cc.request_job_cancel(uuid,integer,text,text,uuid);
DROP FUNCTION cc.admit_device_update_job(text);

-- Ruling 2. The eight tables in foreign key order: the preview categories, changes, target
-- values, preview targets, update jobs, and previews; then the category job rows and category
-- plans. `cc.user_schema_change_jobs.plan_id` references `cc.user_category_plans(plan_id)`, and
-- each preview child table references `cc.user_attribute_previews(preview_id)`.
DROP TABLE cc.user_attribute_preview_categories;
DROP TABLE cc.user_attribute_preview_changes;
DROP TABLE cc.user_attribute_target_values;
DROP TABLE cc.user_attribute_preview_targets;
DROP TABLE cc.user_attribute_update_jobs;
DROP TABLE cc.user_attribute_previews;
DROP TABLE cc.user_schema_change_jobs;
DROP TABLE cc.user_category_plans;