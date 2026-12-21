/**
 * The few extension APIs the clipper uses (Chrome's, which Firefox also serves as `chrome`),
 * typed here instead of pulling in the whole `@types/chrome`.
 */
declare namespace chrome {
  namespace identity {
    function getRedirectURL(path?: string): string;
    function launchWebAuthFlow(details: { url: string; interactive: boolean }): Promise<string>;
  }
  namespace storage {
    const local: {
      get(keys: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  }
  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
    }
    function query(info: { active: boolean; currentWindow: boolean }): Promise<Tab[]>;
    function get(id: number): Promise<Tab>;
    function create(props: { url: string }): Promise<Tab>;
  }
  namespace scripting {
    function executeScript<A extends unknown[], R>(injection: {
      target: { tabId: number };
      func: (...args: A) => R;
      args: A;
    }): Promise<{ result?: R }[]>;
  }
}
