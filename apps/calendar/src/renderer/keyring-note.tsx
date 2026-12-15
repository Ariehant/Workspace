/** Where the person signs in, when the sign-in can't be saved (no secure keyring). */
export function KeyringNote({ className = '' }: { className?: string }) {
  return (
    <p className={`text-xs text-warning ${className}`} data-testid="keyring-note">
      This computer has no secure keyring, so you&apos;ll need to sign in again after restarting
      Workspace Calendar.
    </p>
  );
}
