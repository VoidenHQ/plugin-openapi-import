> A plugin for [Voiden](https://github.com/VoidenHQ) — the developer-first API client.

# OpenAPI Collection Importer

Import OpenAPI v3.0 collections and convert them into native Voiden request files — folder structure, headers, query params, auth, and all body types included.

## Features

- Import OpenAPI v3.0 JSON files
- Automatically creates folder structure matching the collection hierarchy
- Converts requests to native `.void` files
- Supports all HTTP methods
- Imports headers and converts them to headers-table blocks
- Imports query parameters and converts them to query-table blocks
- Imports JSON bodies, form-data, and URL-encoded bodies
- Sanitizes file and folder names for filesystem compatibility
- Nested folder support (unlimited depth)

## Usage

Click the **Import OpenAPI** button in the left sidebar, select a `.json` OpenAPI v3.0 file, and the importer will create a matching folder tree under your active project.

## Sync changes from an updated spec

Open the updated spec and click **OpenAPI Preview**. If the project has requests imported from that file, **Sync changes** lists the endpoints that were added, changed or removed. Nothing is written until you click **Apply**.

- Sync updates the method, URL, parameters, body and response examples. Scripts, assertions, notes and values you edited stay, and the preview says where yours differs from the spec.
- Removed endpoints start unticked. Tick one to move its file to the trash; you are asked to confirm.
- Files with unsaved edits are skipped until you save them.
- Each import folder gets a `.openapi-sync.json` that records what the import wrote. Commit it with your requests.
- For requests imported with an older version there is no such record: the first sync adds what is missing and points out differences, but removes nothing.
- The spec must keep its file name and place in the project.

## Preview a mock response

Expand an endpoint and choose a documented response status in **JSON mock response**, then copy the generated JSON. The preview uses an explicit example first and otherwise generates a small value from the response schema. This first version supports `application/json` and `application/*+json` responses. All documented responses remain listed below, with their existing Example and Schema views.
