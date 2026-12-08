/** Stand-in child that breaks the one-JSON-line protocol. */
process.stdout.write("this is not json\n");
process.stderr.write("fixture: wrote junk\n");
