import { siteOpenGraph } from "@/lib/site/og";
import type { Metadata } from "next";
import { LegalPage } from "@/components/site/legal";

export const metadata: Metadata = { title: "Privacy", description: "How Taviron handles information from this website and the app (draft).", alternates: { canonical: "/privacy" }, openGraph: siteOpenGraph("/privacy") };

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy notice" updated="December 1, 2026">
      <h2>This website</h2>
      <p>When you send the demo request or contact form, we store what you enter (name and email, and optionally company, phone, number of trucks and dispatch bases, and message) so the Taviron team can reply and keep track of the conversation.</p>
      <ul>
        <li>We do not sell this information or use it for advertising.</li>
        <li>To limit abuse, we keep a one-way, keyed fingerprint of the network address a form came from (not the address itself) for a short time.</li>
        <li>This website sets no advertising or analytics cookies.</li>
      </ul>
      <h2>The app</h2>
      <p>
        Companies using Taviron enter their own operational records (customers, orders, loads, delivery tickets, trucks, drivers and users). Each company&apos;s records
        are separated from every other company&apos;s, and are used only to provide the service to that company. Sign-in cookies are used to keep you signed in;
        an early-access cookie remembers that a device was admitted.
      </p>
      <h2 id="phone-location">Phone location for drivers</h2>
      <p>
        A driver can choose to let Taviron use their phone&apos;s location. It is off until the driver turns it on, and they can turn it off at any time.
        It is used only while the driver is on a load and Taviron is open on the phone: to record arrival and departure at the pit and the job site, and to
        show the driver&apos;s company where the truck is, from the first arrival of the working day until the day&apos;s last load is finished, never off duty
        (nothing is recorded while the driver&apos;s hours show them off duty). Only that company sees these positions, and Taviron support during a visit
        the company allows. They are kept for 90 days; after that only the miles driven each day are kept. When a driver turns it off, everything still
        works and they record arrival and departure themselves. Separately, the phone&apos;s location is saved once with a delivery ticket as proof of delivery.
      </p>
      <h2 id="ai">Optional AI features</h2>
      <p>
        Some features, such as Ask Taviron, use artificial intelligence. They are off unless a company chooses to turn them on. When a person uses one, the question
        and the operational data needed to answer it (for example order and load references, dates, quantities and statuses) are sent to OpenAI, our AI provider.
        Before anything is sent, names of people and customers, email addresses and phone numbers are removed or replaced, and internal record identifiers are never sent.
      </p>
      <p>
        If a company turns on ticket photo reading, the photo a driver takes of a paper delivery ticket is sent to OpenAI so the ticket number, quantity and
        time can be read and suggested to the driver, who confirms them before anything is saved. A ticket photo can show whatever is printed or written on the
        ticket, such as a name or a signature, so it cannot be cleaned the way text is. The same OpenAI terms below apply to these photos.
      </p>
      <ul>
        <li>OpenAI does not use this data to train its models.</li>
        <li>OpenAI may keep requests for up to 30 days to detect abuse, then deletes them, unless the law requires longer.</li>
        <li>Taviron does not store the questions or the answers. We keep only usage counts, to apply limits and track cost.</li>
        <li>AI answers are labelled as AI-generated, are checked against the company&apos;s records before they are shown, and never change anything on their own.</li>
      </ul>
      <h2>Service providers</h2>
      <p>We use these providers to run Taviron. Each receives only what it needs for its part of the service:</p>
      <ul>
        <li><strong>Vercel</strong> hosts the website and the app.</li>
        <li><strong>Supabase</strong> hosts the database, sign-in and stored files.</li>
        <li><strong>Resend</strong> delivers the emails Taviron sends, such as sign-in links and replies to forms.</li>
        <li><strong>HERE</strong> calculates truck routes and finds addresses when a company uses route planning. It receives map coordinates or the address being looked up, never names.</li>
        <li><strong>OpenAI</strong> answers questions in the optional AI features, as described above.</li>
        <li><strong>The U.S. National Weather Service</strong> (weather.gov) returns forecasts for job sites. It receives a site&apos;s map coordinates, never names.</li>
        <li><strong>GitHub</strong> runs our database updates and keeps encrypted database backups for a short time.</li>
      </ul>
      <h2>Where it is stored</h2>
      <p>Data is held with the providers above on their infrastructure. The locations and retention periods will be listed here before general availability.</p>
      <h2>Your choices</h2>
      <p>You can ask us to correct or delete what you sent through this website. Use the contact form and say what you would like changed.</p>
    </LegalPage>
  );
}
