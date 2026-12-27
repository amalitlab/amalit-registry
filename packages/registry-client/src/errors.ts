/** The one error the package throws. It carries a code and nothing else: its message is the code, never a token. */
export class RegistryClientError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'RegistryClientError';
  }
}
