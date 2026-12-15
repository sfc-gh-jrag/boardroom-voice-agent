-- Voice model (openai-gpt-live-1, private preview) through the account AI Gateway.
-- Optional: without these grants the app still deploys and works with typed questions.
-- If either statement fails, ask your account team to enable openai-gpt-live-1 for the account.
USE ROLE ACCOUNTADMIN;
GRANT APPLICATION ROLE SNOWFLAKE."CORTEX-MODEL-ROLE-OPENAI-GPT-LIVE-1" TO ROLE VOICE_ROOM_ROLE;
GRANT USAGE ON AI GATEWAY SNOWFLAKE TO ROLE VOICE_ROOM_ROLE;
