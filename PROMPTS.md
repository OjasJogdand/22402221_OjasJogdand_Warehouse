# PROMPTS

This file records the user-authored prompts sent to the AI assistant in chronological order, including prompts sent before this log was created. Each entry contains a short description followed by the prompt text exactly as sent. Application-generated system and mode notices are not user prompts and are not included.

## Prompt 1 — Understand the assignment before coding

Description: Asked for a full explanation of the warehouse material flow assignment, its API, challenges, edge cases, recommended architecture, implementation plan, and submission requirements, without writing code or modifying files.

````text
I have been given this warehouse material flow engine assignment as part of a coding assessment. I have attached the complete problem statement.

First, read the entire document carefully, including all stakeholder requirements, constraints, sample transactions and required APIs.

I want you to help me understand the project before we start coding.

Please explain:

1. What exactly are we supposed to build?
2. What are the main features and all the required API endpoints?
3. What are the major technical challenges, especially concurrency, idempotency, batch isolation and atomic transactions?
4. What are the important edge cases we need to handle?
5. What technologies and architecture would you recommend for this project? Consider simplicity, correctness and the 90-minute time limit.
6. What should our implementation plan look like? Break it into small steps and prioritize the most important features.
7. What exactly needs to be submitted according to the assignment?

Also explain the difficult concepts in simple terms with examples wherever needed.

Do not write any application code or modify files yet. I want to understand the problem first.
Attached file: `C:\Users\Ojas\Downloads\Q1 Warehouse Candidate Brief.pdf`
````

## Prompt 2 — Create the prompt log and record future prompts

Description: Requested creation of `PROMPTS.md` in the project root and instructed that every future prompt be appended in chronological order with a prompt number, a short description, and the exact prompt text.

````text
Create a PROMPTS.md file in the project root if it doesn't already exist.

From now on, whenever I send you a prompt, append its exact text to this file in chronological order, with a prompt number and a short description.
````

## Prompt 3 — Create the log and backfill the two earlier prompts

Description: Repeated the request to create `PROMPTS.md`, record all future prompts, and add the two prompts shared earlier in the conversation.

````text
Create a PROMPTS.md file in the project root if it doesn't already exist.

From now on, whenever I send you a prompt, append its exact text to this file in chronological order, with a prompt number and a short description.
Also add the last 2 prompts that I have shared you in the prompts.md file
````

## Prompt 4 — Automate committing and pushing the prompt log

Description: Requested a Windows-compatible watcher that commits and pushes only `PROMPTS.md` after a 2-second quiet period, avoids duplicate commits, preserves chronological prompt entries, respects the existing Git setup, avoids unrelated changes, and is tested.

````text
Set up automatic committing and pushing of my `PROMPTS.md` to GitHub whenever it changes.
Repo: https://github.com/OjasJogdand/22402221_OjasJogdand_Warehouse

Create a simple Windows-compatible file watcher that waits 2 seconds after changes, then commits and pushes only `PROMPTS.md`. Avoid duplicate commits.

Also, append every prompt I send to `PROMPTS.md` in chronological order without overwriting previous entries.

Check my existing Git setup first, don't overwrite files or include unrelated changes, and test the automation.
````
