/** The mirror's principal: eve's own channel admits it to every session and to `/eve/v1/info`. */
export const operator = {
  username: 'operator',
  password: process.env.OPERATOR_PASSWORD ?? '',
};
