import { Injectable } from '@nestjs/common';
import { CrmAdapter } from './crm-adapter';
import {
  ExportImportAdapter,
  FixtureCrmAdapter,
  ManualAssistAdapter,
} from './local.adapters';
import { TekionBrowserAdapter } from './tekion.adapters';
import { CrmConnector, isCrmConnector } from '../connectors/crm-connector';
import { SandboxCrmConnector } from '../connectors/sandbox-crm.connector';
import { TekionApiConnector } from '../connectors/tekion-api.connector';

/** Future CRM providers are added here; nothing else in the workforce names a vendor. */
@Injectable()
export class CrmAdapterRegistry {
  readonly fixture = new FixtureCrmAdapter();
  /** DEMO sandbox CRM connector (refused in the production tier). */
  readonly sandbox = new SandboxCrmConnector();
  private readonly adapters: CrmAdapter[] = [
    this.fixture,
    new ExportImportAdapter(),
    new ManualAssistAdapter(),
    // Unconfigured by default: every operation BLOCKED until CrmConnectorService installs
    // the tenant-config-backed instance (which is still BLOCKED without credentials).
    new TekionApiConnector(),
    new TekionBrowserAdapter(),
    this.sandbox,
  ];
  all(): CrmAdapter[] {
    return this.adapters;
  }
  get(key: string): CrmAdapter | null {
    return this.adapters.find((a) => a.key === key) ?? null;
  }
  /** Add an adapter, or replace the one registered under the same key. */
  register(adapter: CrmAdapter): void {
    const i = this.adapters.findIndex((a) => a.key === adapter.key);
    if (i >= 0) this.adapters[i] = adapter;
    else this.adapters.push(adapter);
  }
  connectors(): CrmConnector[] {
    return this.adapters.filter(isCrmConnector);
  }
  connector(key: string): CrmConnector | null {
    const a = this.get(key);
    return isCrmConnector(a) ? a : null;
  }
}
