/**
 * A minimal store: holds one state value, changes it only through a reducer,
 * and tells subscribers when it changed. React reads it with
 * `useSyncExternalStore`; the connection code reads it directly.
 *
 * Keeping the state outside React is what lets non-view code (the socket) look
 * at the current state right after dispatching an action.
 */
export interface Store<S, A> {
  getState(): S;
  dispatch(action: A): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<S, A>(reducer: (state: S, action: A) => S, initial: S): Store<S, A> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(action) {
      const next = reducer(state, action);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
