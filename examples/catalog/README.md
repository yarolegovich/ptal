# Catalog

Catalog is a small shared list of items. Guests can browse. Members save items. Admins remove them.

## Entities

- Item — a named thing on the shared list
- Account — a person who signs in

## Roles

- guest
- member
- admin

## Permissions

- guest may browse the catalog and may not save items
- member may create and edit their own items
- admin may delete items and manage members

## Key states

- empty catalog
- signed out
- invalid item
- saved settings
- admin forbidden
