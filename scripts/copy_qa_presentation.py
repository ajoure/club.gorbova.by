"""Presentation repairs for the closed QA export, never for the Source checkout.

No requests, permissions or guards are changed. All anchors are validated before
writing any file, so a changed frozen application fails the export closed.
"""


def bind_qa_presentation(root):
    replacements = {
        'src/components/ai-documents/packages/ClientPackageUsage.tsx': [
            ('        {formsQuery.isLoading ? (',
             '        <p role="status" className="text-sm text-muted-foreground">В QA доступен только просмотр анкет и истории. Генерация, отправки и скачивание файлов отключены.</p>\n\n        {formsQuery.isLoading ? ('),
        ],
        'src/components/onboarding/WelcomeOnboardingModal.tsx': [
            ('  const [isOpen, setIsOpen] = useState(false);',
             '  const [isOpen, setIsOpen] = useState(false);\n'
             '  // Copy QA is read-only: dismiss this optional notice locally.\n'
             '  const [copyDismissedUserId, setCopyDismissedUserId] = useState<string | null>(null);'),
            ('    if (!user || !bootstrapReady || telegramLoading) return;',
             '    if (!user || !bootstrapReady || telegramLoading) return;\n'
             '    if (copyDismissedUserId === user.id) { setIsOpen(false); return; }'),
            ('  }, [user, bootstrapReady, telegramLoading, onboardingState, hasActiveSetup]);',
             '  }, [user, bootstrapReady, telegramLoading, onboardingState, hasActiveSetup, copyDismissedUserId]);'),
            ("    updateOnboardingState.mutate('complete');",
             '    setCopyDismissedUserId(user?.id ?? null);'),
            ("    updateOnboardingState.mutate('dismiss');",
             '    setCopyDismissedUserId(user?.id ?? null);'),
        ],
        'src/pages/admin/AdminSiteBuilder.tsx': [
            ('<div className="space-y-6 p-6">', '<div className="min-w-0 space-y-6 p-4 sm:p-6">'),
            ('<div className="flex items-center justify-between">\n          <div>\n            <h1 className="text-2xl font-bold">Конструктор сайтов</h1>',
             '<div className="flex min-w-0 flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">\n'
             '          <div className="min-w-0">\n            <h1 className="text-2xl font-bold">Конструктор сайтов</h1>'),
            ('<div className="flex items-center gap-2">\n            {/* Видимый entry point в справку */}',
             '<div className="flex min-w-0 flex-wrap items-center gap-2">\n            {/* Видимый entry point в справку */}'),
        ],
        'src/pages/admin/AdminSupport.tsx': [
            ('      <div className="h-[calc(100vh-64px)] flex">',
             '      <div className="flex min-w-0 h-[calc(var(--app-height,100dvh)-108px)]">'),
            ('        <div className="w-96 border-r flex flex-col">',
             '        <div className={cn("w-full min-w-0 flex-col border-r md:flex md:w-96 md:shrink-0", selectedTicketId ? "hidden" : "flex")}>'),
            ('        <div className="flex-1 flex flex-col">\n          {selectedTicket ? (',
             '        <div className={cn("min-w-0 flex-1 flex-col md:flex", selectedTicketId ? "flex" : "hidden")}>\n'
             '          <Button type="button" variant="ghost" className="m-2 self-start md:hidden" onClick={() => setSelectedTicketId(null)}>\n'
             '            К списку обращений\n'
             '          </Button>\n          {selectedTicket ? ('),
        ],
    }
    prepared = []
    for name, changes in replacements.items():
        path = root / name
        original = path.read_text()
        text = original
        for old, new in changes:
            if text.count(old) != 1 or new in original:
                raise RuntimeError('copy_qa_presentation_drift_' + name)
            text = text.replace(old, new)
        prepared.append((path, text))
    for path, text in prepared:
        path.write_text(text)
