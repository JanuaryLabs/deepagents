import { type AuthFn, httpBasic } from 'eve/channels/auth';

/** The group host, the one caller both channels admit. */
export const operator: AuthFn = httpBasic({
  username: 'whatsapp',
  password: process.env.WHATSAPP_PASSWORD ?? '',
});
