// ADR 0137: a new or changed email must be an official work address. Any company domain is fine;
// free public mail (Gmail, Yahoo, Outlook and the like) is refused. Login and password reset do not check this,
// so people who already have such an address keep working.
import { z } from 'zod';

export const NOT_OFFICIAL_EMAIL = 'Use an official work email. Gmail, Yahoo, Outlook and other free mail are not allowed.';

const FREE_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'ymail.com', 'rocketmail.com', 'aol.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
  'proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me', 'zoho.com', 'zohomail.com', 'mail.com', 'email.com', 'inbox.com',
  'tutanota.com', 'tutanota.de', 'tuta.io', 'tuta.com', 'fastmail.com', 'hey.com', 'hushmail.com', 'duck.com', 'mail.ru',
  'bk.ru', 'list.ru', 'inbox.ru', 'qq.com', '163.com', '126.com', 'sina.com', 'rediffmail.com', 'aim.com', 'lycos.com',
  // Common misspellings, so a typo is not let through as a "company" domain.
  'gmaill.com', 'gmial.com', 'gamil.com', 'gmai.com', 'gmal.com', 'gmail.co', 'gmail.con', 'gmail.cm', 'gnail.com', 'gmailcom.com',
  'yaho.com', 'yahooo.com', 'yahoo.con', 'yhoo.com', 'hotmal.com', 'hotmial.com', 'hotmail.con', 'outlok.com', 'outlook.con',
  'mailinator.com', 'guerrillamail.com', 'temp-mail.org', '10minutemail.com', 'yopmail.com', 'sharklasers.com',
]);
// Providers with a country version too, such as yahoo.co.uk or hotmail.fr.
const FREE_BRANDS = /^(yahoo|hotmail|outlook|live|windowslive|gmx|yandex|web|libero|orange|wanadoo|laposte|t-online|freenet|rambler|seznam|naver|daum|hanmail)\.[a-z.]{2,8}$/;

export const isOfficialEmail = (email: string): boolean => {
  const domain = email.trim().toLowerCase().split('@').pop() ?? '';
  return !!domain && !FREE_DOMAINS.has(domain) && !FREE_BRANDS.test(domain);
};

export const officialEmail = z.string().trim().toLowerCase().email().max(254).refine(isOfficialEmail, NOT_OFFICIAL_EMAIL);
