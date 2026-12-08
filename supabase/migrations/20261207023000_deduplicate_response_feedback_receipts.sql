-- Retain the earliest observed receipt so a replay cannot renew its analytics window.
LOCK TABLE public.response_feedback IN SHARE ROW EXCLUSIVE MODE;

WITH ranked_feedback AS (
  SELECT id, row_number() OVER (
    PARTITION BY guild_id, message_id, user_id, feedback_type
    ORDER BY created_at ASC NULLS LAST, id
  ) AS receipt_rank
  FROM public.response_feedback
)
DELETE FROM public.response_feedback AS feedback
USING ranked_feedback
WHERE feedback.id = ranked_feedback.id AND ranked_feedback.receipt_rank > 1;

CREATE UNIQUE INDEX IF NOT EXISTS response_feedback_receipt_unique
ON public.response_feedback (guild_id, message_id, user_id, feedback_type);

-- DOWN MIGRATION (duplicates removed by the upgrade are deliberately unrecoverable)
-- DROP INDEX IF EXISTS public.response_feedback_receipt_unique;
