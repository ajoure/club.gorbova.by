import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";

export function CloseYearPricing() {
  return (
    <section id="pricing" className="container mx-auto px-4 py-28">
      <div className="mx-auto max-w-xl space-y-6 text-center">
        <p className="text-sm text-muted-foreground">«Закрой год» · поток 2025–2026</p>
        <h1 className="text-3xl font-bold md:text-5xl">Набор закрыт</h1>
        <p className="text-muted-foreground">
          Продажа участия в этом потоке завершена. Если вы уже приобрели курс,
          ваши материалы остаются в личной библиотеке.
        </p>
        <Button asChild size="lg">
          <Link to="/products?tab=library">Открыть мою библиотеку</Link>
        </Button>
      </div>
    </section>
  );
}
