-- ============================================================
-- 057_fix_bot_message_newlines.sql
-- Fix bot_message rows seeded without E'' prefix in migration 015.
--
-- Migration 015 inserted several bot_message rows without the E''
-- prefix, so \n sequences were stored as literal backslash-n
-- (two characters) instead of real newlines (chr(10)).
-- The existing syncTemplateUpgrades() covers known keys, but this
-- migration comprehensively repairs any remaining rows.
-- ============================================================

UPDATE bot_messages
SET message_text = REPLACE(message_text, chr(92) || 'n', char(10)),
    updated_at = CURRENT_TIMESTAMP
WHERE message_text LIKE '%' || chr(92) || 'n%';
