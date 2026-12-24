export class XVerificationRequired extends Error {
  readonly code = 'x_verification';
  constructor() { super('X 要求安全验证，请在比特浏览器完成验证后恢复任务'); }
}

export function isXVerification(url: string) {
  return /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:account\/access|i\/flow\/(?:verify|challenge))(?:[/?#]|$)/i.test(url);
}

export function checkXVerification(url: string) {
  if (isXVerification(url)) throw new XVerificationRequired();
}
