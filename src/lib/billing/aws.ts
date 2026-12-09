import {

  CostExplorerClient,
  GetCostAndUsageCommand

} from "@aws-sdk/client-cost-explorer";

import {
  BillingItem
} from "@/types/billing";

import {
  getUniqueAWSAccounts
} from "@/lib/aws/accounts";

import {
  classifyAWSAccounts
} from "@/lib/billing/explorer";

/*
  Tags consultados para el resumen: solo los activados para cost allocation
  (verificado empíricamente en las 36 cuentas). "Environment"/"Owner"/
  "CostCenter" no están activados → CE siempre devuelve "Sin tag" y cada
  uno cuesta una consulta extra por cuenta.
*/

const TAG_KEYS = [

  "proyecto",
  "cliente"

];

function getKey(
  item: BillingItem
) {

  return [

    item.provider,
    item.accountId,
    item.service,
    item.month

  ].join("|");

}

function extractTagValue(
  raw: string
) {

  if (!raw) {

    return "Sin tag";

  }

  if (raw.includes("$")) {

    return (
      raw.split("$")[1]
      || "Sin tag"
    );

  }

  return raw;

}

export async function getAWSBilling():
Promise<BillingItem[]> {

  try {

    /*
      Consolidated billing: el payer (p. ej. mtxcore-master-aws) ve en su CE
      los costos de TODAS las cuentas vinculadas. Consultarlo sin filtro junto
      con los miembros duplicaría todo el gasto de la organización, así que
      al payer se le aplica un Filter por su propia LINKED_ACCOUNT (verificado:
      devuelve exactamente su gasto propio) y los miembros se consultan normal
      (su vista ya es solo la suya).
    */
    const classification =
      await classifyAWSAccounts();

    const accounts = [
      ...classification.members,
      ...classification.standalone,
      ...classification.payers
    ];

    const consolidated:
      Record<string, BillingItem> = {};

    for (const account of accounts) {

      const isPayer =
        classification.payers.some(
          (p) => p.id === account.id
        );

      const linkedFilter =
        isPayer
          ? {
              Dimensions: {
                Key: "LINKED_ACCOUNT" as const,
                Values: [
                  account.id
                ]
              }
            }
          : undefined;

      const client =
        new CostExplorerClient({

          region: "us-east-1",

          credentials: {

            accessKeyId:
              account.accessKeyId,

            secretAccessKey:
              account.secretAccessKey

          }

        });

      const now =
        new Date();

      const start =
        new Date(

          now.getFullYear(),
          now.getMonth() - 5,
          1

        );

      const end =
        new Date(

          now.getFullYear(),
          now.getMonth() + 1,
          1

        );

      /*
        Base billing
      */

      const baseResponse =
        await client.send(

          new GetCostAndUsageCommand({

            TimePeriod: {

              Start:
                start
                  .toISOString()
                  .split("T")[0],

              End:
                end
                  .toISOString()
                  .split("T")[0]

            },

            Granularity:
              "MONTHLY",

            Metrics: [
              "UnblendedCost"
            ],

            Filter:
              linkedFilter,

            GroupBy: [

              {
                Type: "DIMENSION",
                Key: "SERVICE"
              }

            ]

          })

        );

      /*
        Base rows
      */

      for (
        const period of
        baseResponse.ResultsByTime || []
      ) {

        const month =
          period.TimePeriod?.Start
            ?.slice(0, 7) || "";

        for (
          const group of
          period.Groups || []
        ) {

          const service =
            group.Keys?.[0]
            || "Unknown";

          if (
            service === "__tag__"
          ) {

            continue;

          }

          const cost =
            Number(

              group.Metrics
                ?.UnblendedCost
                ?.Amount || 0

            );

          if (cost <= 0) {

            continue;

          }

          const item:
            BillingItem = {

            provider:
              "AWS",

            accountName:
              account.name,

            accountId:
              account.id,

            service,

            region:
              "global",

            cost,

            currency:
              group.Metrics
                ?.UnblendedCost
                ?.Unit || "USD",

            month,

            tags: {}

          };

          consolidated[
            getKey(item)
          ] = item;

        }

      }

      /*
        Tag enrichment
      */

      for (
        const tagKey of TAG_KEYS
      ) {

        /*
          key de fila → valor de tag → costo acumulado
          (para elegir el valor dominante, no el último)
        */

        const tagCosts =
          new Map<
            string,
            Map<string, number>
          >();

        const tagResponse =
          await client.send(

            new GetCostAndUsageCommand({

              TimePeriod: {

                Start:
                  start
                    .toISOString()
                    .split("T")[0],

                End:
                  end
                    .toISOString()
                    .split("T")[0]

              },

              Granularity:
                "MONTHLY",

              Metrics: [
                "UnblendedCost"
              ],

              Filter:
                linkedFilter,

              GroupBy: [

                {
                  Type: "DIMENSION",
                  Key: "SERVICE"
                },

                {
                  Type: "TAG",
                  Key: tagKey
                }

              ]

            })

          );

        for (
          const period of
          tagResponse.ResultsByTime || []
        ) {

          const month =
            period.TimePeriod?.Start
              ?.slice(0, 7) || "";

          for (
            const group of
            period.Groups || []
          ) {

            const service =
              group.Keys?.[0]
              || "Unknown";

            const rawTag =
              group.Keys?.[1]
              || "";

            const tagValue =
              extractTagValue(
                rawTag
              );

            const tagCost =
              Number(
                group.Metrics
                  ?.UnblendedCost
                  ?.Amount || 0
              );

            const temp:
              BillingItem = {

              provider:
                "AWS",

              accountName:
                account.name,

              accountId:
                account.id,

              service,

              month,

              cost: 0,

              currency:
                "USD"

            };

            const key =
              getKey(temp);

            if (
              !consolidated[key]
            ) {

              continue;

            }

            /*
              Acumular el costo por valor de tag y quedarse con el
              dominante: antes el último grupo de CE sobreescribía el
              valor, mostrando un tag arbitrario por fila.
            */

            if (
              !tagCosts.has(key)
            ) {

              tagCosts.set(
                key,
                new Map()
              );

            }

            const byValue =
              tagCosts.get(key)!;

            byValue.set(
              tagValue,
              (byValue.get(tagValue) || 0)
                + tagCost
            );

          }

        }

        for (
          const [key, byValue] of
            tagCosts
        ) {

          if (
            !consolidated[key]
          ) {

            continue;

          }

          let dominant =
            "Sin tag";

          let dominantCost =
            -Infinity;

          for (
            const [value, cost] of
              byValue
          ) {

            if (
              cost > dominantCost
            ) {

              dominant = value;

              dominantCost = cost;

            }

          }

          consolidated[
            key
          ].tags = {

            ...(consolidated[
              key
            ].tags || {}),

            [tagKey]:
              dominant

          };

        }

      }

    }

    return Object.values(
      consolidated
    );

  } catch (error) {

    console.error(
      "AWS BILLING ERROR:",
      error
    );

    return [];

  }

}