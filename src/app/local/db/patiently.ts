/**
 * Runs `open`, and runs it again after a short wait while it fails with an error `again` accepts.
 * The last error is thrown when the tries run out; any other error at once.
 */
export async function patiently<T>(
  open: () => Promise<T>,
  again: (error: unknown) => boolean,
  { tries, waitMs }: { tries: number; waitMs: number },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await open();
    } catch (error) {
      if (attempt >= tries || !again(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}
