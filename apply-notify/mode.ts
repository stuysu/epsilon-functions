// Sending is opt-in per server: only APPLY_EMAIL_MODE=send sends real email.
export function shouldDryRun(mode?: string): boolean {
    return mode !== 'send';
}
