-- Preserve existing feedback and deduplicate only newly recorded interaction IDs.
CREATE UNIQUE INDEX IF NOT EXISTS user_feedback_interaction_unique
  ON public.user_feedback ((metadata->>'interactionId'))
  WHERE metadata ? 'interactionId';
