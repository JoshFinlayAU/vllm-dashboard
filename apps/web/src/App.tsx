import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiSend, fetchSession, SESSION_KEY } from './api.js';
import { ErrorState, LoadingState } from './components/States.js';
import { TimeWindowProvider } from './components/TimeWindow.js';
import { LoginPage } from './LoginPage.js';
import { PAGES } from './pages.js';
import { Link, usePath } from './router.js';

function SignOutButton() {
  const queryClient = useQueryClient();
  const signOut = useMutation({
    mutationFn: () => apiSend<void>('POST', '/api/logout'),
    onSuccess: () => {
      queryClient.setQueryData(SESSION_KEY, null);
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== SESSION_KEY[0] });
    },
  });
  return (
    <button type="button" className="button-quiet" onClick={() => signOut.mutate()}>
      Sign out
    </button>
  );
}

function Shell() {
  const path = usePath();
  const page = PAGES.find((candidate) => candidate.path === path);
  return (
    <>
      <header className="shell-header">
        <span className="shell-title">vLLM Dashboard</span>
        <nav className="shell-nav" aria-label="Pages">
          {PAGES.map((candidate) => (
            <Link key={candidate.path} to={candidate.path}>
              {candidate.title}
            </Link>
          ))}
        </nav>
        <SignOutButton />
      </header>
      <TimeWindowProvider>
        <main className="page">{page ? <page.component /> : <h1>Page not found</h1>}</main>
      </TimeWindowProvider>
    </>
  );
}

export function App() {
  const session = useQuery({ queryKey: SESSION_KEY, queryFn: fetchSession });
  if (session.isPending) {
    return (
      <main className="page">
        <LoadingState />
      </main>
    );
  }
  if (session.isError) {
    return (
      <main className="page">
        <ErrorState
          message="The server could not be reached."
          onRetry={() => void session.refetch()}
        />
      </main>
    );
  }
  return session.data ? <Shell /> : <LoginPage />;
}
