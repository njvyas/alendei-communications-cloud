/**
 * Imported first by `sms-single-part.int-spec.ts` and `sms-single-part-billing.int-spec.ts`
 * (CTO decision D5/E, 29-Nov-2026: single-part SMS pilot). Configuration is validated once, when
 * the application module is loaded, so the ceiling must be set before anything imports it;
 * `setup-env.ts` pins the development default of 10 for every other suite.
 */
process.env.SMS_MAX_SEGMENTS = '1';
