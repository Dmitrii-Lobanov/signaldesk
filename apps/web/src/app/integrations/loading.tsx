import styles from "../page.module.css";

export default function IntegrationsLoading() {
  return (
    <div className={styles.page}>
      <main className={styles.main}>
        <p className={styles.eyebrow}>WORKSPACE SETTINGS</p>

        <h1>Integrations</h1>

        <section className={styles.panel}>
          <p role="status">Loading integrations…</p>
        </section>
      </main>
    </div>
  );
}
