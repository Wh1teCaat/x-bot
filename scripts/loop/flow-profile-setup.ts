type ProfileSetupOptions = {
  setupProfile?: boolean;
  checkOnly: boolean;
  loopOnly: boolean;
  copyProfile: boolean;
};

export function shouldSetupBlankProfile(
  { setupProfile, checkOnly, loopOnly, copyProfile }: ProfileSetupOptions,
  env: NodeJS.ProcessEnv,
  hasPersona: () => boolean,
): boolean {
  if (checkOnly || loopOnly || copyProfile) return false;
  const enabled = setupProfile ?? /^(true|1)$/i.test(env.AUTO_SETUP_BLANK_PROFILE ?? '');
  return enabled && !hasPersona();
}
