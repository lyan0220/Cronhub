export const WAKE_FETCH_BUDGET = 40;

export class SubrequestBudget {
  private used = 0;

  constructor(readonly limit: number = WAKE_FETCH_BUDGET) {}

  tryAcquire(): boolean {
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }
}

export class BudgetExhaustedError extends Error {
  constructor() {
    super("子请求预算耗尽");
    this.name = "BudgetExhaustedError";
  }
}
