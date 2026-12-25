# Dictate with your STT service

This fork can transcribe dictation with the owner's STT service. It appears as **STT service (Voxtral)** among the speech models of the environment. Audio goes to the service, which forwards it to Mistral. The text goes to OpenAI for correction.

## Choose it

1. Start the service's container. T3 Code expects it at `http://127.0.0.1:8443` on the environment's host.
2. Open **Settings → Voice** and set **Transcribe with** to the environment.
3. Under **Advanced → Models**, select **Use model** on the entry.

You can also use **Voice input** below the thread details in the right sidebar. Choose the environment under **Source**, then select **STT service (Voxtral)** under **Model**. Choosing a microphone moves it to the top of the same priority list you see in **Settings → Voice**.

Leave **Clean up transcripts** off, because the service already corrects its transcripts. **Auto** as the language uses the default language of the service.

With an empty dictionary, the service uses its own list of terms. As soon as your dictionary has an entry, it replaces that list.

To use another address, set `T3CODE_STT_SERVICE_URL` for the server. It accepts `https` addresses, and `http` only on the same host. `off` removes the entry. An address it can't use also removes the entry and logs an error.

## Send automatically

**Advanced → Microphone → Send dictation automatically** decides what **Send** does while you record. **Stop** never sends. The **On**, **Automatic** and **Off** options on the card correspond to **Always**, **Automatic** and **Never** in Settings.

- **Always** sends the transcript, even if it may be missing words.
- **Automatic** keeps a transcript in the composer if it may be missing words. Only the STT service can tell, so other engines always send.
- **Never** ends the recording and keeps the text in the composer.

## When something goes wrong

If only the transcription fails, the recording is kept and the microphone button retries it. The recording is lost when no speech was heard, when you cancel, or when the connection to the T3 server drops while you record.

Errors, **No speech heard** and the notice about missing words offer to copy a report. Paste it into a chat with an agent. It contains what you saw, the technical details, and where the agent should look.

Open **Details** on the card to check the returned text and timing. When space is tight or the terminal sits below the thread details, the card collapses. You can still copy the report from its header.

**Settings → Voice → Last dictation** keeps the report of the latest dictation on this device, also after a restart, while the servers are down, or when a dictation hangs and you cancel it. The report includes the text the service returned, so check it before you share it with someone else.
