import type { ProductExtensionSnapshot, ProductDynamicToolSpec } from './product-extensions/contracts';

type Namespace = {
  type: 'namespace';
  name: string;
  description: string;
  tools: (ProductDynamicToolSpec & { type: 'function'; deferLoading: true })[];
};

// Resolve from the actual dispatcher. Sanitized exposed names cannot be split
// reliably and must remain the identifiers used for validation and approval.
export function bindDeferredTools(snapshot: Pick<ProductExtensionSnapshot, 'dynamicTools' | 'hostToolDispatcher'>, generation: string) {
  const dispatcher = snapshot.hostToolDispatcher;
  if (!dispatcher?.resolveIdentity) return;
  const groups = new Map<string, Namespace>();
  const routes = new Map<string, Map<string, string>>();
  for (const tool of snapshot.dynamicTools) {
    const identity = dispatcher.resolveIdentity(tool.name);
    if (!identity || !/^[A-Za-z0-9_-]{1,64}$/.test(identity.nativeName)) return;
    const { serverId, nativeName } = identity;
    let group = groups.get(serverId);
    if (!group) {
      const name = 'agenteam_' + groups.size + '_' + generation.replaceAll('-', '');
      group = { type: 'namespace', name, description: serverId, tools: [] };
      groups.set(serverId, group);
      routes.set(name, new Map());
    }
    const bindings = routes.get(group.name)!;
    if (bindings.has(nativeName)) return;
    bindings.set(nativeName, tool.name);
    group.tools.push({ ...tool, type: 'function', name: nativeName, deferLoading: true });
  }
  return {
    declarations: [...groups.values()],
    resolve(namespace: unknown, tool: string) {
      if (typeof namespace !== 'string') return;
      const exposed = routes.get(namespace)?.get(tool);
      if (exposed && dispatcher.resolveIdentity?.(exposed)) return exposed;
      return undefined;
    },
  };
}
