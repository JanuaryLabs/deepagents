import { type AuthFn, httpBasic } from 'eve/channels/auth';

/** The group host, the one caller both channels admit. */
export const operator: AuthFn<Request> = httpBasic({
  username: 'whatsapp',
  password: process.env.WHATSAPP_PASSWORD ?? '',
});
