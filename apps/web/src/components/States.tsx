import type { UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';

export function LoadingState({ label = 'Loading' }: { label?: string }) {
  return (
    <p className="state" role="status">
      {label}
    </p>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="state">{children}</p>;
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="state" role="alert">
      <p>{message}</p>
      {onRetry && (
        <button type="button" className="button-quiet" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

// The loading and error states every data panel shares. Renders children once data is in.
export function QueryBoundary<T>(props: {
  query: UseQueryResult<T>;
  errorMessage?: string;
  children: (data: T) => ReactNode;
}) {
  const { query, errorMessage = 'This data could not be loaded.', children } = props;
  if (query.isPending) return <LoadingState />;
  if (query.isError) {
    return <ErrorState message={errorMessage} onRetry={() => void query.refetch()} />;
  }
  return <>{children(query.data)}</>;
}
