import { Injectable } from '@nestjs/common';

/**
 * The connection confirmation listeners of the auth module. GoogleConnectionService notifies
 * every registered listener after `cc.confirm_google_customer` commits. Another module registers
 * through this provider, so the auth module never imports the jobs module.
 */
@Injectable()
export class GoogleConnectionListener {
  private readonly listeners: Array<() => void> = [];

  /** Register one callback to run after a Google customer confirmation commits. */
  register(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** Notify every registered callback. Each callback starts its own work and catches its faults. */
  confirmed(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
