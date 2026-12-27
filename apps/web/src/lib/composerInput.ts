import { isElementOfAnyWindow } from "./ownerWindow";

/** Calls `onInput` when the user types, pastes, drops or picks a file in a composer of this document. */
export function subscribeComposerInput(view: Document, onInput: () => void): () => void {
  const listener = ({ target }: Event) => {
    if (isElementOfAnyWindow(target) && target.closest("[data-chat-composer-form]")) onInput();
  };
  const events = ["beforeinput", "paste", "drop", "change"] as const;
  for (const event of events) view.addEventListener(event, listener, true);
  return () => {
    for (const event of events) view.removeEventListener(event, listener, true);
  };
}
