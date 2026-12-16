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

## Prompt 5 — Plan the design documents before implementation

Description: Requested `DESIGN.md`, `ASSUMPTIONS.md`, and an initial `DECISIONS.md` for a Node.js, Express, and PostgreSQL implementation, with emphasis on correctness under concurrency, preservation of the prompt automation, and committing the planning files before application code.

````text
Before writing any application code, study the complete warehouse assessment brief and plan the system.

I'm planning to use Node.js, Express and PostgreSQL.

1. Create `DESIGN.md` (around 1–2 pages) explaining the architecture, database tables, API design, concurrency handling, idempotency, offline retries and real-time updates.
2. Create `ASSUMPTIONS.md` listing the assumptions you're making where the brief is unclear.
3. Initialize `DECISIONS.md` with the required sections: What works / What partly works / What I did not do, ADR records, and Where the AI was wrong and how I caught it.

Pay special attention to preventing negative inventory, handling duplicate transaction IDs even when requests arrive concurrently, keeping moves atomic, and preventing different batches from mixing in one bin.

Don't write any application code yet. Don't overcomplicate the design; prioritize correctness and what can realistically be implemented in 90 minutes.

Check the existing repository first, preserve my PROMPTS.md automation, and commit the planning files before starting implementation. Show me the files and explain the important design decisions before proceeding.
````

## Prompt 6 — Implement and commit the planning files

Description: Approved implementation of the planning files, asked for them to be committed, and requested that both the previous prompt and this prompt be committed as well.

````text
I am ready,start the implementation of these files DESIGN.md, ASSUMPTIONS.md, and DECISIONS.md,and also commit these files .One more thing,dont forget to commit the previous prompt and this prompt as well.
````

## Prompt 7 — Start backend setup without Docker

Description: Requested the initial Express and local PostgreSQL setup with database tables and constraints, a health-check endpoint, a clean project structure, environment handling, `.env.example`, README and DECISIONS updates, verification, and small commits. Docker is explicitly excluded.

````text
The planning files are ready. Now let's start implementing the backend.

Use the design and assumptions we created. I'm using Node.js, Express and PostgreSQL. Do not use Docker or Docker Compose. I will run PostgreSQL locally on my machine.

Start with the basic project setup:
1. Set up the Express server and PostgreSQL connection.
2. Create the required database tables and constraints.
3. Add a basic health-check endpoint.
4. Set up a clean project structure.
5. Add environment variable handling and a `.env.example`.

Keep the code simple and avoid unnecessary abstractions. Don't implement all the inventory APIs yet.

After making these changes, run the server, verify the database connection and test the health-check endpoint. Fix any issues you find.

Update or create README.md with setup instructions for running everything locally without Docker and DECISIONS.md with any important decisions. Keep committing changes in small meaningful steps.
At the end,tell me what changes you have made,and test it.
````

## Prompt 8 — Implement all remaining inventory APIs and SSE

Description: Requested implementation of all remaining required inventory APIs (Receive, Pick, Move, bin snapshot, bin transactions, and SSE stream), including concurrency, idempotency, batch compatibility, atomic moves, validation, offline retry handling, testing, documentation, and commits.

````text
Now implement all the remaining required APIs from the assessment:

- POST `/inventory/receive`, `/inventory/pick`, `/inventory/move`
- GET `/inventory/{bin}`, `/transactions/{bin}`
- GET `/stream/inventory` using SSE.

Implement the complete  logic, including safe concurrent updates, idempotency using transaction_id, batch compatibility, atomic moves and inventory validation. Handle the offline retry scenario as described in the brief.
Use the existing design and PostgreSQL setup. Keep the code simple. 
Test all important cases, especially concurrent picks, duplicate requests and failed moves. Fix issues, update README.md and DECISIONS.md, and commit your changes.
Finally, tell me what works, what is incomplete, and how to test everything.
````

## Prompt 9 — Final assessment-focused review

Description: Requested a final review against the original brief, checking every mandatory requirement, fixing bugs or missing functionality with emphasis on concurrency, idempotency, atomic moves, offline retries, and SSE, without extra features, and updating DECISIONS.md with final status.

````text
Do a final assessment-focused review of the entire project against the original problem statement. Check every mandatory requirement, and fix any bugs or missing functionality. Pay special attention to concurrent picks, duplicate transaction IDs, atomic moves, offline retries and SSE updates. Don't add unnecessary features or UI. Update DECISIONS.md with what works, what partly works and what is not implemented. Give me a final checklist of requirements and results.
````
