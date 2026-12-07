process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test?schema=public';
process.env.JWT_ACCESS_SECRET = 'test_access_secret';
process.env.JWT_ACCESS_EXPIRES_IN = '1d';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret';
process.env.JWT_REFRESH_EXPIRES_IN = '30d';
process.env.CORS_ORIGINS = 'http://localhost:3000';
process.env.CENTRIFUGO_TOKEN_SECRET = 'test_centrifugo_token_secret';
process.env.CENTRIFUGO_API_KEY = 'test_centrifugo_api_key';
process.env.CENTRIFUGO_API_URL = 'http://centrifugo.test:8000';
process.env.S3_REGION = 'us-east-1';
process.env.S3_BUCKET = 'portal-test';
process.env.S3_ACCESS_KEY_ID = 'test_access_key';
process.env.S3_SECRET_ACCESS_KEY = 'test_secret_key';
process.env.SYNC_WEBHOOK_SECRET = 'test_sync_secret';
// ADR 0052: chat tests run with chat on; tests/chat/chat-off.test.ts covers it off.
process.env.CHAT_ENABLED = 'true';
// Push stays off unless a test turns it on itself. dotenv never overrides a set variable, so a developer's
// backend/.env with real VAPID keys (the load-test setup writes them) cannot switch push on for the suite.
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';
process.env.VAPID_SUBJECT = '';
// ADR 0063: tests never reach Gemini. The fake provider is selected and any developer key is blanked.
process.env.AI_PROVIDER = 'fake';
process.env.AI_API_KEY = '';
process.env.AI_KEY_TIER = 'free';
