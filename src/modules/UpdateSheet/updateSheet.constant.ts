export const STATION_UPDATE_REQUIRED_MESSAGE =
  'Please submit your station update with your name before using the Update Sheet.';

export const MESSAGE_MAX_CHARACTERS = 2500;

// Carried over from the current portal as they are: a message containing any of these is refused.
export const RESTRICTED_WORDS = [
  'adult content', 'bank', 'betting tips', 'buy', 'call me', 'casino tricks', 'credit', 'credit repair',
  'crypto', 'crack', 'escort', 'email', 'exploit', 'fees', 'gambling', 'gmail', 'hack', 'id card',
  'linkedin', 'loan approval', 'mobile', 'money', 'netlify', 'outlook', 'pay', 'paypal', 'payment',
  'phone number', 'porn', 'private', 'skype', 'telegram', 'text me', 'transfer', 'western union',
  'whatsapp', 'yahoo', 'outside',
] as const;

/** Entries are grouped by day in the company time zone (Asia/Dhaka, UTC+6, no daylight saving). */
export const DAY_OFFSET = '+06:00';
