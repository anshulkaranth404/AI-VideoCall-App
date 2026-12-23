/**
 * Coordinates the speaking floor across up to 3 simultaneous AI agents in one room
 * so two agents never emit overlapping outbound audio at the same time.
 */
export class RoomSpeakingCoordinator {
  private holderAgentId: string | null = null;

  tryAcquire(agentId: string): boolean {
    if (this.holderAgentId === null || this.holderAgentId === agentId) {
      this.holderAgentId = agentId;
      return true;
    }
    return false;
  }

  release(agentId: string): void {
    if (this.holderAgentId === agentId) {
      this.holderAgentId = null;
    }
  }

  getHolder(): string | null {
    return this.holderAgentId;
  }

  isHeldByOther(agentId: string): boolean {
    return this.holderAgentId !== null && this.holderAgentId !== agentId;
  }

  reset(): void {
    this.holderAgentId = null;
  }
}
