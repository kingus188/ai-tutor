import { AppError } from "../../http/errors";

export const TUTORING_RETRY_AFTER_SECONDS = 5;

interface Holder {
  conversationId?: string;
  executionId?: string;
}

export interface AdmissionTicket {
  /** Record which turn holds the owner's slot so a rejected sibling can point to it. */
  identify(conversationId: string, executionId?: string): void;
  /** Idempotent: completion, failure, cancellation and cleanup may all call it. */
  release(): void;
}

/**
 * Process-local admission for model-backed tutoring turns. The service runs as a
 * single instance, and both HTTP listeners share one object.
 */
export class TutoringAdmission {
  private running = 0;
  private readonly owners = new Map<string, Holder>();

  constructor(readonly maxConcurrent: number) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1)
      throw new Error("Tutoring concurrency must be a positive integer");
  }

  get active(): number {
    return this.running;
  }

  /** Reserve synchronously, before any await, so two requests cannot both pass. */
  admit(owner?: string): AdmissionTicket {
    if (owner !== undefined) {
      const holder = this.owners.get(owner);
      if (holder)
        throw new AppError(
          409,
          "STUDENT_TURN_ACTIVE",
          "上一个问题还在回答中，请等它完成或停止后再提问",
          { activeTurn: { ...holder } },
        );
    }
    if (this.running >= this.maxConcurrent)
      throw new AppError(429, "TUTORING_BUSY", "答疑排队中，请稍候", {
        retryAfterSeconds: TUTORING_RETRY_AFTER_SECONDS,
      });
    this.running++;
    const holder: Holder = {};
    if (owner !== undefined) this.owners.set(owner, holder);
    let released = false;
    return {
      identify: (conversationId, executionId) => {
        if (released) return;
        holder.conversationId = conversationId;
        if (executionId) holder.executionId = executionId;
      },
      release: () => {
        if (released) return;
        released = true;
        this.running--;
        if (owner !== undefined && this.owners.get(owner) === holder)
          this.owners.delete(owner);
      },
    };
  }
}
