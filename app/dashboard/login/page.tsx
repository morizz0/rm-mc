export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const ERRORS: Record<string, string> = {
  wrong: "Wrong password.",
  locked: "Too many failed attempts. Wait 15 minutes and try again.",
};

export default async function LoginPage({ searchParams }: Props) {
  const sp = await searchParams;
  const error = typeof sp.e === "string" ? ERRORS[sp.e] : undefined;
  return (
    <div className="narrow">
      <h1>rm/mc dashboard</h1>
      <div className="card">
        {error ? <p className="notice">{error}</p> : null}
        <form method="post" action="/dashboard/session">
          <input type="hidden" name="action" value="login" />
          <label htmlFor="password">Admin password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required autoFocus />
          <div className="buttons">
            <button className="btn btn-approve" type="submit">
              Log in
            </button>
          </div>
        </form>
        <p className="muted">The password is ADMIN_PASSWORD in your .env file.</p>
      </div>
    </div>
  );
}
