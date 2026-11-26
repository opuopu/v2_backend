process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test?schema=public';
process.env.JWT_ACCESS_SECRET = 'test_access_secret';
process.env.JWT_ACCESS_EXPIRES_IN = '1d';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret';
process.env.JWT_REFRESH_EXPIRES_IN = '30d';
process.env.CORS_ORIGINS = 'http://localhost:3000';
