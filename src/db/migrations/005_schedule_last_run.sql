ALTER TABLE scheduled_jobs ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE scheduled_jobs ADD COLUMN IF NOT EXISTS last_job_id UUID;
