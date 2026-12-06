/**
 * Keeps a failure inside the strategy backtest UI from taking the whole page down (which would also drop the live
 * stream): shows the error in place instead, with a way to clear the result.
 */
import { Component, type ReactNode } from "react";

interface Props { children: ReactNode; onReset?: () => void; label: string; /** what to press after the reset */ again?: string }
interface State { error: Error | null }

export class Boundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error): void {
    console.error(`${this.props.label} failed:`, error);
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="ml-check warn" role="alert">
        <b>{this.props.label} could not be shown:</b> {this.state.error.message}.{" "}
        {this.props.onReset && (
          <button className="link" onClick={() => { this.setState({ error: null }); this.props.onReset!(); }}>
            Clear the result and press {this.props.again ?? "Run backtest"} again
          </button>
        )}
      </div>
    );
  }
}
