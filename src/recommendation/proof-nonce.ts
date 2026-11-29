// Internal. The replay-store callback shared by the proof verifiers. It runs only after a signature
// has verified, so unsigned input cannot fill the caller's store, and any throw or non-true answer
// counts as "seen before".

export async function nonceAccepted<T>(accept: (info: T) => boolean | Promise<boolean>, info: T): Promise<boolean> {
  try {
    return (await accept(info)) === true;
  } catch {
    return false;
  }
}
