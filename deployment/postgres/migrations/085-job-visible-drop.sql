-- OU access S3-B4: drop the four-argument cc.job_visible form (S3 design section 3.8 and
-- choice SC12). The five-argument form from 084 is the one rule; it keeps its grant.

DROP FUNCTION cc.job_visible(uuid,integer,text,uuid);