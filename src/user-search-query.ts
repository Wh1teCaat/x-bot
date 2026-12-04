export const DEFAULT_FASHION_SEARCH_QUERIES = [
  'chanel', 'met gala', 'fashion week', 'vogue korea',
  'arab fashion', 'dubai fashion week', 'موضة', 'أزياء عربية', 'أزياء خليجية', 'أسبوع الموضة في الرياض',
];

const userSearchQuery = /^[A-Za-z0-9_' [\p{Script_Extensions=Arabic}&&[\p{Letter}\p{Mark}\p{Decimal_Number}]]]{1,50}$/v;

export function isUserSearchQuery(query: string): boolean {
  return userSearchQuery.test(query);
}
